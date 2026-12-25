//! Compatible native directory locks around metadata read/modify/write.
use crate::{fs, ProjectsContext, ProjectsError, ProjectsResult};
use codevalanche_fs_journal::lock::{try_acquire_directory, DirectoryLockGuard, DirectoryReleaseError};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
/// The files are already changed: say so beside whatever failed after them.
pub(super) fn with_durable_mutation(mut error: ProjectsError, result: &Value) -> ProjectsError {
    let mut details = error.details.take().and_then(|v| v.as_object().cloned()).unwrap_or_default();
    details.insert("durableMutation".into(), result.clone());
    error.details = Some(Value::Object(details));
    error
}
pub enum LeaseReleaseError { CleanupOnly(ProjectsError), Uncertain(ProjectsError) }
impl LeaseReleaseError { pub fn into_error(self)->ProjectsError{match self{Self::CleanupOnly(e)|Self::Uncertain(e)=>e}} }
const OWNER_PREFIX: &str = "codevalanche-workspace-mutation:pid-";
/// How long a release retries a record that a scanner or a backup holds open.
/// The lock folder stays held meanwhile, and a page write also holds
/// `mutation_lock()`, which stops the writes of every project. Another app
/// waits two seconds for the folder: this time, the last attempt and up to half
/// a second for the closing lease file must fit in them.
const RELEASE_RETRY: Duration = Duration::from_millis(1200);

/// The owner ids of this process's leases that have not ended.
static LIVE: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
/// Keeps an owner id in [`LIVE`]. Dropping it is the only way out, so a panic
/// or an early return cannot leave the id of an ended lease behind.
struct LiveOwner(String);
impl LiveOwner {
    fn new(id: String) -> Self {
        LIVE.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone());
        Self(id)
    }
}
impl Drop for LiveOwner {
    fn drop(&mut self) {
        LIVE.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}
/// Whether a record names a lease of this very process that has ended and only
/// could not delete its record. The process id alone proves nothing: a lease
/// kept through a relocation is live, and ids are reused.
fn ended_here(record: &Value) -> bool {
    let pid = std::process::id();
    record["ownerPid"] == pid
        && record["ownerId"].as_str().is_some_and(|owner| {
            owner.starts_with(&format!("{OWNER_PREFIX}{pid}:boot-"))
                && !LIVE.lock().unwrap_or_else(|e| e.into_inner()).contains(owner)
        })
        && record["ownerProcessStartFingerprint"].as_str().is_some_and(|recorded| {
            crate::recovery::process_fingerprint(pid).as_deref() == Some(recorded)
        })
}
/// Deletes this lease's own record. One that stays held past [`RELEASE_RETRY`]
/// is a leftover for the next lease; one that is missing or names another
/// owner means that this lease was lost.
fn remove_own_record(path: &Path, owner: &str) -> Result<(), LeaseReleaseError> {
    let started = Instant::now();
    loop {
        let last = started.elapsed() >= RELEASE_RETRY;
        let error = match fs::read_json(path) {
            Ok(v) if v["ownerId"] == owner => match delete_record(path) {
                Ok(()) => return Ok(()),
                Err(e) => ProjectsError::from(e),
            },
            Ok(_) => {
                return Err(LeaseReleaseError::Uncertain(ProjectsError::new(
                    500,
                    "",
                    "workspace_lease_heartbeat_lost",
                )))
            }
            Err(e) => e,
        };
        if error.code != "io_error" || error.status == 404 {
            return Err(LeaseReleaseError::Uncertain(error));
        }
        if last {
            return Err(LeaseReleaseError::CleanupOnly(error));
        }
        thread::sleep(Duration::from_millis(25));
    }
}
fn delete_record(path: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if tests::deletion_denied() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    std::fs::remove_file(path)
}
pub struct DirectoryLease {
    guard: Arc<Mutex<Option<DirectoryLockGuard>>>,
    failure: Arc<Mutex<Option<String>>>,
    stop: Option<mpsc::Sender<()>>,
    thread: Option<thread::JoinHandle<()>>,
    lease_file: Option<(PathBuf, LiveOwner)>,
    acquired_ms: i64,
    started: Instant,
}
impl DirectoryLease {
    pub fn acquire(
        ctx: &ProjectsContext,
        root: &Path,
        relative: &str,
        on_held: &str,
    ) -> ProjectsResult<Self> {
        Self::acquire_with_timeout(ctx,root,relative,on_held,Duration::from_secs(2),false)
    }
    /// The project's conversation list. On a disk of this computer its holder runs (a dead one's lock is taken over at
    /// once), so a longer wait only outlasts a slow disk: two seconds were not enough for a new
    /// conversation while the computer was busy, and it was refused. Within the 15 s the window waits.
    pub fn conversation_list(ctx: &ProjectsContext, root: &Path) -> ProjectsResult<Self> {
        Self::acquire_with_timeout(ctx, root, ".creator/conversations.json.lock", "conversation_index_lock_held", Duration::from_secs(10), false)
    }
    /// Bounded ledgers use the incumbent thirty-second wait and legacy migration.
    pub fn ledger(ctx:&ProjectsContext,root:&Path,relative:&str,on_held:&str)->ProjectsResult<Self>{
        Self::acquire_with_timeout(ctx,root,relative,on_held,Duration::from_secs(30),true)
    }
    fn acquire_with_timeout(ctx:&ProjectsContext,root:&Path,relative:&str,on_held:&str,timeout:Duration,legacy:bool)->ProjectsResult<Self>{
        let path = fs::checked_path(root, relative, true)?;
        std::fs::create_dir_all(path.parent().unwrap())?;
        fs::checked_path(root, relative, true)?;
        let now = chrono::DateTime::parse_from_rfc3339(&ctx.timestamp()?)
            .unwrap()
            .timestamp_millis();
        let started = Instant::now();
        let guard = loop {
            if legacy { recover_legacy_file(&path,now+started.elapsed().as_millis() as i64)?; }
            match try_acquire_directory(&path, now + started.elapsed().as_millis() as i64, 30000)
                .map_err(|e| ProjectsError::new(500, "", e.to_string()))?
            {
                Some(g) => break g,
                None => {
                    if started.elapsed() >= timeout {
                        return Err(ProjectsError::new(
                            500,
                            "",
                            format!("{on_held}:{}", path.display()),
                        ));
                    }
                    thread::sleep(Duration::from_millis(20));
                }
            }
        };
        let guard = Arc::new(Mutex::new(Some(guard)));
        let failure = Arc::new(Mutex::new(None));
        let (g, f) = (guard.clone(), failure.clone());
        let (tx, rx) = mpsc::channel();
        let worker = thread::spawn(move || loop {
            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Some(guard) = g.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                        if let Err(e) = guard.heartbeat(now + started.elapsed().as_millis() as i64)
                        {
                            *f.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.to_string());
                            break;
                        }
                    }
                }
            }
        });
        Ok(Self {
            guard,
            failure,
            stop: Some(tx),
            thread: Some(worker),
            lease_file: None,
            acquired_ms: now,
            started,
        })
    }
    pub fn workspace(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Self> {
        let root = ctx.metadata_root(m)?;
        Self::workspace_at(ctx, &root)
    }
    pub fn workspace_at(ctx: &ProjectsContext, root: &Path) -> ProjectsResult<Self> {
        Self::workspace_in(ctx, root, ".creator")
    }
    /// Recovery can lock the already-staged metadata directory without
    /// recreating a .creator directory at the retired project location.
    pub fn workspace_at_metadata(
        ctx: &ProjectsContext,
        metadata_dir: &Path,
    ) -> ProjectsResult<Self> {
        fs::assert_physical_directory(metadata_dir)?;
        Self::workspace_in(ctx, metadata_dir, "")
    }
    fn workspace_in(ctx: &ProjectsContext, root: &Path, prefix: &str) -> ProjectsResult<Self> {
        let relative = |name: &str| {
            if prefix.is_empty() {
                name.to_owned()
            } else {
                format!("{prefix}/{name}")
            }
        };
        let mut held = Self::acquire(
            ctx,
            &root,
            &relative("workspace.lease.json.lock"),
            "workspace_lease_held_lock_held",
        )?;
        let path = fs::checked_path(&root, &relative("workspace.lease.json"), true)?;
        let now = ctx.timestamp()?;
        let now_ms = chrono::DateTime::parse_from_rfc3339(&now)
            .unwrap()
            .timestamp_millis();
        if path.exists() {
            let prior = match fs::read_json(&path) {
                Ok(v) if v.is_object() => Some(v),
                Ok(_) => {
                    let quarantine = path.with_file_name(format!(
                        "workspace.lease.json.corrupt.{now_ms}.{}",
                        uuid::Uuid::new_v4()
                    ));
                    let _ = codevalanche_fs_journal::atomic::move_entry(&path, &quarantine);
                    None
                }
                Err(e) if e.code == "invalid_json" => {
                    let quarantine = path.with_file_name(format!(
                        "workspace.lease.json.corrupt.{now_ms}.{}",
                        uuid::Uuid::new_v4()
                    ));
                    let _ = codevalanche_fs_journal::atomic::move_entry(&path, &quarantine);
                    None
                }
                Err(e) => return Err(e),
            };
            if let Some(prior) = prior
                .filter(|p| p["v"] == 1 && p["ownerId"].as_str().is_some_and(|s| !s.is_empty()))
                .filter(|p| !ended_here(p))
            {
                let owner = prior["ownerId"].as_str().unwrap();
                let expiry = prior["expiresAt"].as_str().unwrap_or("");
                let expired = chrono::DateTime::parse_from_rfc3339(expiry)
                    .ok()
                    .is_some_and(|t| t.timestamp_millis() <= now_ms);
                if !expired {
                    return Err(ProjectsError::new(
                        500,
                        "",
                        format!("workspace_lease_held:{owner}:expires={expiry}"),
                    ));
                }
                let pid = prior["ownerPid"]
                    .as_u64()
                    .and_then(|p| u32::try_from(p).ok())
                    .or_else(|| {
                        regex::Regex::new(r"(?:^|:)pid-(\d+)(?::|$)")
                            .unwrap()
                            .captures(owner)
                            .and_then(|c| c[1].parse().ok())
                    });
                let dead = pid.is_some_and(|pid| {
                    crate::recovery::process_alive(pid) == Some(false)
                        || prior["ownerProcessStartFingerprint"]
                            .as_str()
                            .is_some_and(|expected| {
                                crate::recovery::process_fingerprint(pid)
                                    .is_some_and(|actual| actual != expected)
                            })
                });
                if !dead {
                    return Err(ProjectsError::new(
                        500,
                        "",
                        format!("run_lease_expired_requires_takeover:{owner}:{expiry}"),
                    ));
                }
            }
        }
        let owner = format!(
            "{OWNER_PREFIX}{}:boot-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        );
        let expiry = chrono::DateTime::parse_from_rfc3339(&now).unwrap()
            + chrono::Duration::milliseconds(30000);
        let mut lease = json!({"v":1,"ownerId":owner,"acquiredAt":now,"heartbeatAt":now,"expiresAt":expiry.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"ownerPid":std::process::id()});
        if let Some(fingerprint) = crate::recovery::process_fingerprint(std::process::id()) {
            lease["ownerProcessStartFingerprint"] = json!(fingerprint);
        }
        let owner = LiveOwner::new(owner);
        fs::write_json(&path, &lease)?;
        held.lease_file = Some((path, owner));
        Ok(held)
    }
    /// Validate the native held identity immediately before publication.
    pub fn check(&self) -> ProjectsResult<()> {
        if let Some(message) = self.failure.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            return Err(ProjectsError::new(500, "", message.clone()));
        }
        let mut held = self.guard.lock().unwrap_or_else(|e| e.into_inner());
        let guard = held.as_mut().ok_or_else(|| ProjectsError::new(500, "", "workspace_lease_unavailable"))?;
        guard.heartbeat(self.acquired_ms + self.started.elapsed().as_millis() as i64)
            .map_err(|e| ProjectsError::new(500, "", e.to_string()))
    }
    pub fn finish(mut self) -> ProjectsResult<()> { self.release() }
    pub fn finish_classified(mut self) -> Result<(), LeaseReleaseError> { self.release_classified() }
    /// Ends the lease of a save whose outcome is already settled. A lock that
    /// could not be cleaned up does not undo it; the next lease takes a leftover
    /// record back.
    pub(super) fn finish_settled(self) -> ProjectsResult<()> {
        match self.finish_classified() {
            Ok(()) | Err(LeaseReleaseError::CleanupOnly(_)) => Ok(()),
            Err(LeaseReleaseError::Uncertain(error)) => Err(error),
        }
    }
    /// Keep the live-owner lease record while releasing the directory handle
    /// before the registry atomically stages its metadata root. Peers still
    /// refuse the live lease, including after expiry; liveness governs takeover.
    pub fn prepare_relocation(&mut self) -> ProjectsResult<()> {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        if let Some(error) = self
            .failure
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            return Err(ProjectsError::new(500, "", error));
        }
        if let Some(guard) = self.guard.lock().unwrap_or_else(|e| e.into_inner()).take() {
            guard
                .release()
                .map_err(|e| ProjectsError::new(500, "", e.to_string()))?;
        }
        Ok(())
    }
    /// Call immediately after the caller's checked atomic root rename. The
    /// retained owner token is then removed from the staged root by finish().
    pub fn rebase_after_rename(&mut self, from: &Path, to: &Path) -> ProjectsResult<()> {
        if let Some((path, _)) = self.lease_file.as_mut() {
            let relative = path.strip_prefix(from).map_err(|_| {
                ProjectsError::new(500, "", "Workspace lease relocation root mismatch.")
            })?;
            *path = to.join(relative);
        }
        Ok(())
    }
    fn release(&mut self) -> ProjectsResult<()> { self.release_classified().map_err(LeaseReleaseError::into_error) }
    fn release_classified(&mut self) -> Result<(), LeaseReleaseError> {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        let mut error = self
            .failure
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .map(|m| ProjectsError::new(500, "", m));
        let mut cleanup=None;
        if let Some((path, owner)) = self.lease_file.take() {
            match remove_own_record(&path, &owner.0) {
                Ok(()) => {}
                Err(LeaseReleaseError::Uncertain(e)) => error = Some(e),
                Err(LeaseReleaseError::CleanupOnly(e)) => cleanup = Some(e),
            }
            // The holder's work is done and its record settled: `owner` leaves
            // the live set here, before the lock folder lets anyone else in.
        }
        if let Some(g) = self.guard.lock().unwrap_or_else(|e| e.into_inner()).take() {
            if let Err(e) = g.release_classified() {
                match e {DirectoryReleaseError::Uncertain(e)=>error=Some(ProjectsError::new(500,"",e.to_string())),DirectoryReleaseError::CleanupOnly(e)=>cleanup=Some(ProjectsError::new(500,"",e.to_string()))}
            }
        }
        match (error,cleanup) { (Some(e),_)=>Err(LeaseReleaseError::Uncertain(e)),(None,Some(e))=>Err(LeaseReleaseError::CleanupOnly(e)),(None,None)=>Ok(()) }
    }
}
/// Migration is serialized with the same compatible `.migration` directory.
/// Unknown or foreign-host live legacy owners keep their lock.
fn recover_legacy_file(path:&Path,now:i64)->ProjectsResult<()> {
    let observed=match std::fs::symlink_metadata(path){Ok(m) if m.file_type().is_file()=>m,Ok(_)=>return Ok(()),Err(e) if e.kind()==std::io::ErrorKind::NotFound=>return Ok(()),Err(e)=>return Err(e.into())};
    let migration=PathBuf::from(format!("{}.migration",path.display()));
    let Some(guard)=try_acquire_directory(&migration,now,10_000).map_err(|e|ProjectsError::new(500,"",e.to_string()))? else{return Ok(())};
    let result=(||{
        let current=std::fs::symlink_metadata(path)?;if !current.file_type().is_file(){return Ok(());}
        let at=current.modified()?.duration_since(std::time::UNIX_EPOCH).map(|v|v.as_millis() as i64).unwrap_or(i64::MAX);
        if now-at<=30_000{return Ok(());}
        let source=std::fs::read_to_string(path)?;
        if let Ok(v)=serde_json::from_str::<Value>(&source){
            let valid=v["token"].as_str().is_some_and(|s|!s.is_empty())&&v["hostname"].as_str().is_some_and(|s|!s.is_empty())&&v["pid"].as_u64().is_some_and(|p|p>0&&p<=u32::MAX as u64)&&v["acquiredAt"].as_str().is_some_and(|s|chrono::DateTime::parse_from_rfc3339(s).is_ok());
            if valid {
                let local=local_hostname();
                if local.as_deref()!=v["hostname"].as_str()||crate::recovery::process_alive(v["pid"].as_u64().unwrap() as u32)!=Some(false){return Ok(());}
            }
        }
        let latest=std::fs::symlink_metadata(path)?;
        if !latest.file_type().is_file()||latest.len()!=current.len()||latest.modified()?!=current.modified()?||std::fs::read_to_string(path)?!=source{return Ok(());}
        let quarantine=PathBuf::from(format!("{}.legacy-stale.{}.{}",path.display(),std::process::id(),uuid::Uuid::new_v4()));
        codevalanche_fs_journal::atomic::move_entry(path,&quarantine)?;std::fs::remove_file(quarantine)?;
        let cleanup=PathBuf::from(format!("{}.cleanup",path.display()));
        if let Ok(meta)=std::fs::symlink_metadata(&cleanup){if meta.file_type().is_dir(){std::fs::remove_dir_all(cleanup)?;}else if meta.file_type().is_file(){std::fs::remove_file(cleanup)?;}}
        Ok(())
    })();
    let _=observed;let released=guard.release().map_err(|e|ProjectsError::new(500,"",e.to_string()));result.and(released)
}
#[cfg(windows)]
fn local_hostname()->Option<String>{
    #[link(name="kernel32")] unsafe extern "system"{fn GetComputerNameW(buffer:*mut u16,size:*mut u32)->i32;}
    let mut buffer=[0u16;256];let mut length=buffer.len() as u32;
    if unsafe{GetComputerNameW(buffer.as_mut_ptr(),&mut length)}==0{None}else{Some(String::from_utf16_lossy(&buffer[..length as usize]))}
}
#[cfg(unix)]
fn local_hostname()->Option<String>{let mut bytes=[0u8;256];if unsafe{libc::gethostname(bytes.as_mut_ptr().cast(),bytes.len())}!=0{return None;}let end=bytes.iter().position(|v|*v==0).unwrap_or(bytes.len());String::from_utf8(bytes[..end].to_vec()).ok()}
impl Drop for DirectoryLease {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

#[cfg(test)]
#[path = "files_lease_tests.rs"]
mod tests;
