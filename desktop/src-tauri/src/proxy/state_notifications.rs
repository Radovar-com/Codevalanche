//! Native observation only. File metadata is read here, never through Node.
//! No application payload, path or account identifier goes onto the stream.
use std::{collections::{BTreeMap, BTreeSet}, fs, hash::{Hash, Hasher}, path::{Path, PathBuf},
    sync::{Arc, Mutex}, thread, time::Duration};
use std::{pin::Pin, task::{Context, Poll}, future::Future, io::Read};
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::{Body, Frame};
use super::{bodies::{ProxyBody, ProxyBodyError}, cookies::{self, SessionCookieJar}};

pub const PATH: &str = "/__codevalanche/state-notifications/v1";
/// The page's `STATE_SOURCES` lists the same names in the same order: a name
/// the page does not know closes its stream (n10 S3 0043: `approvals`).
pub const SOURCES: [&str; SOURCE_COUNT] = ["settings", "updates", "unread", "running", "automations", "automation-health", "approvals", "files", "local-ai", "journal-ready", "codex-sign-in"];
const SOURCE_COUNT: usize = 11;
/// `codex-sign-in`: Codevalanche's own Codex sign-in, or the person's choice of shared history,
/// changed. Both are files under the user data (`providers/codex-subscription/auth.json`, which the
/// official `codex login` writes, and `codex-history-separation.json`), so they are simply watched.
/// The row that offers that sign-in asked every three seconds while it waited for it.
const CODEX_SIGN_IN: usize = 10;
/// A verified native journal publishes a new UUID in the profile's `running.json`.
const JOURNAL_READY: usize = 9;
/// `local-ai`: what the Local AI screen shows moved (a transfer's status or bytes, the engine going
/// up or down). The local models' owner looks every two seconds and writes this signal when it did.
const LOCAL_AI: usize = 8;
pub const LOCAL_AI_SOURCE: &str = SOURCES[LOCAL_AI];
/// `files`: something changed inside a project folder (the folders `workspace-root.json` points at).
/// The other sources watch the app's own records; until 27 Nov 2026 nothing told the page that a
/// project's files had changed, so the open file, the running review and the changes panel each asked
/// every 5 s. See [`ProjectWatches`].
const FILES: usize = 7;
// Faster than the shortest original observation cadence (download: 500 ms)
// and safely under the 250 ms health-revocation test settle window.
const SCAN_MS: u64 = 200;
/// Heartbeat cadence for the SSE notification stream while idle. Real changes
/// wake subscribers immediately via `StateNotifications::notify`.
const HEARTBEAT_MS: u64 = 5_000;
/// Whole trees (workspaces, the run journal: ~18k entries on a real profile)
/// are looked at once a second (every TREE_EVERY scans), not every 100 ms: walking them ten
/// times a second kept 1-2 cores busy on an idle app (1.1.27/1.1.28). n10 H3-a:
/// once a second still held a third of a core on an idle real profile (13,950
/// entries, p50 587 ms a walk), so a tree the system watches for us is walked
/// again only after the system says something in it changed ([`TreeWatch`]).
const TREE_EVERY: u64 = 5;
/// A census that failed (more than MAX_ENTRIES, an unknown `workspace-root.json`
/// layout, a link) is retried after one tree period, then twice as late each
/// time, up to this many tree periods (30 s). Performance audit, 7 Nov 2026: the
/// unavailable state used to force both whole trees every 100 ms, so the most
/// expensive walk ran ten times a second, failed again, and never stopped.
const CENSUS_RETRY_MAX_PERIODS: u64 = 30;
/// n10 H3-a: a tree the system watches is still walked periodically as a safety
/// net (every 5 minutes) so a change the OS missed is still recovered without
/// burning idle CPU every minute.
const WATCHED_TREE_WALK_PERIODS: u64 = 300;
/// RV2 F1: Windows can drop the tail of a burst without any event (a buffer
/// overflow reads zero bytes, which notify 8 does not report). After the
/// announcements stop, an announced tree is walked again this many tree
/// periods later (3 s, 10 s). A tree nobody changes is not walked at all.
const SETTLING_WALKS: [u64; 2] = [3, 10];
const MAX_ENTRIES: usize = 100_000;

#[cfg(test)]
fn native_profile(root: &Path) -> Arc<StateNotifications> {
    let values = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), root.to_string_lossy().into_owned()),
        ("CODEVALANCHE_WORKSPACE_ROOT".into(), root.join("workspaces").to_string_lossy().into_owned()),
        ("CODEVALANCHE_AGENT_EVENT_LOG_ROOT".into(), root.join("agent").to_string_lossy().into_owned()),
    ]);
    let broker = StateNotifications::for_profile(&values, &root.join("settings.json")).unwrap();
    broker.bind_sidecar_status(None, None);
    broker
}

#[cfg(test)]
#[path = "state_notifications_stream_tests.rs"]
mod stream_tests;

#[cfg(test)]
mod native_profile_tests {
    use super::*;

    fn ready_versions(broker: &StateNotifications) -> [u64; SOURCE_COUNT] {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            if let Some(v) = broker.versions() { break v }
            assert!(std::time::Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
    }

    /// 27 Nov 2026: a change inside a project folder is announced; what the census skips is not.
    #[test]
    fn a_change_inside_a_project_folder_is_announced_and_an_ignored_one_is_not() {
        let fixture = tempfile::tempdir().unwrap();
        let project = fixture.path().join("project");
        fs::create_dir(&project).unwrap();
        fs::create_dir(project.join("node_modules")).unwrap();
        let folders = BTreeMap::from([(project.as_path(), identity(&project))]);
        let mut projects = ProjectWatches::new();
        assert!(projects.take(&folders), "arming says once that what came before the watch is unknown");
        let settled = |projects: &mut ProjectWatches| {
            let deadline = std::time::Instant::now() + Duration::from_millis(400);
            let mut seen = false;
            while std::time::Instant::now() < deadline {
                seen |= projects.take(&folders);
                thread::sleep(Duration::from_millis(20));
            }
            seen
        };
        settled(&mut projects);
        fs::write(project.join("node_modules").join("package.json"), b"{}").unwrap();
        assert!(!settled(&mut projects), "a write under node_modules is not a change of the project");
        // What a build writes is not a change either: a compile would announce every second.
        fs::create_dir_all(project.join("target").join("debug")).unwrap();
        settled(&mut projects); // creating "target" itself is seen once, as a new folder of the project
        fs::write(project.join("target").join("debug").join("app.d"), b"x").unwrap();
        assert!(!settled(&mut projects), "a write under target is not a change of the project");
        assert!(build_output(&project, &project.join(".next").join("cache").join("a")));
        assert!(!build_output(&project, &project.join("src").join("builder.ts")), "only whole folder names count");
        fs::write(project.join("page.tsx"), b"export {}").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !projects.take(&folders) {
            assert!(std::time::Instant::now() < deadline, "the write to page.tsx was not announced");
            thread::sleep(Duration::from_millis(20));
        }
        // A folder no longer named is no longer watched.
        assert!(!projects.take(&BTreeMap::new()));
        assert!(projects.watchers.is_empty());
    }

    /// n10 S3 0043: a revision written under `approvals` changes only the
    /// `approvals` source.
    #[test]
    fn n10_s3_an_approvals_signal_changes_only_the_approvals_source() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let broker = native_profile(root);
        let before = ready_versions(&broker);
        crate::native_composition::agents_automations::publish_state_notification(&root.join(".state-notifications"), "approvals").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            let now = broker.versions().unwrap();
            if now[6] != before[6] {
                assert_eq!(now[..6], before[..6], "only approvals changed");
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("the approvals signal was not observed");
    }

    /// 27 Nov 2026: the local models' signal changes only the `local-ai` source.
    #[test]
    fn a_local_ai_signal_changes_only_the_local_ai_source() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let broker = native_profile(root);
        let before = ready_versions(&broker);
        crate::native_composition::agents_automations::publish_state_notification(&root.join(".state-notifications"), LOCAL_AI_SOURCE).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            let now = broker.versions().unwrap();
            if now[LOCAL_AI] != before[LOCAL_AI] {
                assert_eq!(now[..LOCAL_AI], before[..LOCAL_AI], "only local-ai changed");
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("the local-ai signal was not observed");
    }

    /// 27 Nov 2026: the official `codex login` writing Codevalanche's own sign-in is announced,
    /// and only on its own source. The folder does not exist before the first sign-in.
    #[test]
    fn the_own_codex_sign_in_appearing_changes_only_the_codex_sign_in_source() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let broker = native_profile(root);
        let before = ready_versions(&broker);
        let home = root.join("providers").join("codex-subscription");
        fs::create_dir_all(&home).unwrap();
        fs::write(home.join("auth.json"), b"{}").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            let now = broker.versions().unwrap();
            if now[CODEX_SIGN_IN] != before[CODEX_SIGN_IN] {
                assert_eq!(now[..CODEX_SIGN_IN], before[..CODEX_SIGN_IN], "only codex-sign-in changed");
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("the own Codex sign-in was not observed");
    }

    #[test]
    fn native_profile_observes_settings_without_a_node_producer_heartbeat() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let settings = root.join("settings.json");
        let broker = native_profile(root);
        fs::write(&settings, "{\"fixture\":true}").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if broker.versions().is_some_and(|versions| versions[0] > 0) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("native settings observation depended on a retired Node heartbeat");
    }

    #[test]
    fn native_profile_keeps_incomplete_watcher_coverage_unavailable() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let workspaces = root.join("workspaces");
        fs::create_dir(&workspaces).unwrap();
        let broker = native_profile(root);
        fs::write(workspaces.join("workspace-root.json"), "{\"schemaVersion\":0}").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if broker.versions().is_none() { return; }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("native composition hid incomplete watcher coverage");
    }
}

#[cfg(test)]
#[path = "state_notifications_h3a_tests.rs"]
mod h3a_tests;

#[derive(Clone)]
pub struct WatchSpec {
    path: PathBuf,
    sources: Vec<usize>,
    recursive: bool,
    journal_readiness: bool,
    separate_child: Option<&'static str>,
}
impl WatchSpec {
    pub fn file(path: PathBuf, sources: Vec<usize>) -> Self {
        Self { path, sources, recursive: false, journal_readiness: false, separate_child: None }
    }
    pub fn tree(path: PathBuf, sources: Vec<usize>) -> Self {
        Self { recursive: true, ..Self::file(path, sources) }
    }
    fn journal_readiness(path: PathBuf) -> Self {
        Self { journal_readiness: true, ..Self::file(path, vec![JOURNAL_READY]) }
    }

    fn journal(path: PathBuf, sources: Vec<usize>) -> Vec<Self> {
        const RECEIPTS: &str = "steer-receipts-v1";
        let mut journal = Self::tree(path, sources);
        let child = journal.path.join(RECEIPTS);
        // A change to the live journal must not repeatedly walk thousands
        // of unrelated receipt directories. Watch them independently, with
        // the same catch-up, settling walks and periodic safety check.
        if fs::symlink_metadata(&journal.path).is_ok_and(|m| m.is_dir())
            && fs::symlink_metadata(&child).is_ok_and(|m| m.is_dir()) {
            journal.separate_child = Some(RECEIPTS);
            let receipts = Self::tree(child, journal.sources.clone());
            vec![journal, receipts]
        } else {
            vec![journal]
        }
    }
}

// File-only watches need exactly size, creation time and last write time.
// Keep the original metadata path for directories, links, special paths
// and unexpected Windows errors. No result is reused across scans.
#[cfg(windows)]
enum WatchedFile {
    Missing,
    Present(u64, std::time::SystemTime, std::time::SystemTime),
}

#[cfg(windows)]
fn direct_file_stamp(path: &Path) -> Option<WatchedFile> {
    use std::{os::windows::ffi::OsStrExt, path::{Component, Prefix}, time::SystemTime};
    use windows_sys::Win32::{
        Foundation::FILETIME,
        Storage::FileSystem::{GetFileAttributesExW, GetFileExInfoStandard,
            WIN32_FILE_ATTRIBUTE_DATA, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT},
    };
    if !path.is_absolute() || !matches!(path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))) {
        return None;
    }
    let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
    if name.len() >= 260 || name.contains(&0) { return None }
    name.push(0);
    let mut data = WIN32_FILE_ATTRIBUTE_DATA::default();
    // SAFETY: name is terminated, and data matches GetFileExInfoStandard.
    let ok = unsafe { GetFileAttributesExW(name.as_ptr(), GetFileExInfoStandard, (&raw mut data).cast()) };
    if ok == 0 {
        return (std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound)
            .then_some(WatchedFile::Missing);
    }
    if data.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return None;
    }
    fn timestamp(time: FILETIME) -> Option<SystemTime> {
        let ticks = (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
        let epoch = SystemTime::UNIX_EPOCH.checked_sub(Duration::from_secs(11_644_473_600))?;
        epoch.checked_add(Duration::new(ticks / 10_000_000, (ticks % 10_000_000) as u32 * 100))
    }
    let len = (u64::from(data.nFileSizeHigh) << 32) | u64::from(data.nFileSizeLow);
    Some(WatchedFile::Present(len, timestamp(data.ftLastWriteTime)?, timestamp(data.ftCreationTime)?))
}

fn journal_marker_stamp(path: &Path) -> Option<(u64, Option<std::time::SystemTime>)> {
    const MARKER_LIMIT: u64 = 256;
    #[cfg(windows)]
    if let Some(stamp) = direct_file_stamp(path) {
        return match stamp {
            WatchedFile::Present(len, modified, _) if len <= MARKER_LIMIT => Some((len, Some(modified))),
            _ => None,
        };
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MARKER_LIMIT { return None }
    Some((metadata.len(), metadata.modified().ok()))
}

fn journal_readiness_revision(path: &Path) -> Option<uuid::Uuid> {
    const MARKER_LIMIT: u64 = 256;
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MARKER_LIMIT { return None }
    let marker: serde_json::Value = serde_json::from_reader(fs::File::open(path).ok()?.take(MARKER_LIMIT)).ok()?;
    if marker.get("source")?.as_str()? != "running" { return None }
    uuid::Uuid::parse_str(marker.get("revision")?.as_str()?).ok()
}

#[derive(Clone, Copy)]
struct NotificationSnapshot {
    versions: [u64; SOURCE_COUNT],
    journal_revision: Option<uuid::Uuid>,
}

pub struct StateNotifications {
    epoch: String,
    state: Mutex<Option<NotificationSnapshot>>,
    notify: Arc<tokio::sync::Notify>,
    producer_health: Mutex<Option<PathBuf>>,
    sidecar_status: Mutex<Option<Arc<crate::sidecar_supervisor::SidecarStatus>>>,
    node_demand: Mutex<Option<std::sync::Weak<crate::sidecar_supervisor::demand::NodeDemand>>>,
    native_producer: std::sync::atomic::AtomicBool,
    /// Whole-tree census walks since start (diagnostics; performance audit, 7 Nov 2026).
    tree_walks: Arc<std::sync::atomic::AtomicU64>,
}

impl StateNotifications {
    pub fn start(mut specs: Vec<WatchSpec>) -> Result<Arc<Self>, &'static str> {
        if specs.is_empty() || specs.iter().any(|s| !s.path.is_absolute() || s.sources.is_empty() || s.sources.iter().any(|v| *v >= SOURCES.len())) {
            return Err("notification_watch_invalid");
        }
        let journal_marker = specs.iter().find(|spec| spec.journal_readiness).map(|spec| spec.path.clone());
        specs.retain(|spec| !spec.journal_readiness);
        let mut journal_stamp = journal_marker.as_deref().and_then(journal_marker_stamp);
        let mut journal_revision = journal_marker.as_deref().and_then(journal_readiness_revision);
        let mut watches = specs.into_iter().map(WatchEntry::new).collect::<Result<Vec<_>, _>>()
            .map_err(|_| "notification_watch_unavailable")?;
        let tree_walks = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let snapshot = NotificationSnapshot { versions: [0; SOURCE_COUNT], journal_revision };
        let broker = Arc::new(Self { epoch: uuid::Uuid::new_v4().to_string(), state: Mutex::new(Some(snapshot)), notify: Arc::new(tokio::sync::Notify::new()), producer_health: Mutex::new(None), sidecar_status: Mutex::new(None), node_demand: Mutex::new(None), native_producer: std::sync::atomic::AtomicBool::new(false), tree_walks: tree_walks.clone() });
        let weak = Arc::downgrade(&broker);
        thread::Builder::new().name("state-notifications".into()).spawn(move || {
            let mut versions = [0u64; SOURCE_COUNT];
            let mut scans = 0u64;
            // Consecutive failed censuses and the scan at which the next may run.
            // A producer that comes back is not a census failure: it recovers at once.
            let mut census_failures = 0u32;
            let mut census_retry_at = 0u64;
            let mut projects = ProjectWatches::new();
            loop {
                thread::sleep(Duration::from_millis(SCAN_MS));
                let Some(broker) = weak.upgrade() else { break };
                if !broker.producer_healthy() {
                    census_failures = 0;
                    broker.withdraw();
                    continue
                }
                scans = scans.wrapping_add(1);
                if census_failures > 0 && scans < census_retry_at { continue }
                // This worker is the sole writer, so coverage cannot change mid-scan.
                let recovering = broker.versions().is_none();
                let period = scans % TREE_EVERY == 0;
                let Ok(mut any_changed) = refresh(&mut watches, period, recovering, &tree_walks, &mut versions) else {
                    census_failures = census_failures.saturating_add(1);
                    let periods = 1u64.checked_shl(census_failures - 1).unwrap_or(u64::MAX).min(CENSUS_RETRY_MAX_PERIODS);
                    census_retry_at = scans.saturating_add(TREE_EVERY * periods);
                    broker.withdraw();
                    continue
                };
                census_failures = 0;
                // Only open & parse `running.json` when its metadata stamp actually changed.
                if let Some(marker_path) = journal_marker.as_deref() {
                    let current_stamp = journal_marker_stamp(marker_path);
                    if current_stamp != journal_stamp {
                        journal_stamp = current_stamp;
                        if let Some(revision) = journal_readiness_revision(marker_path) {
                            if journal_revision != Some(revision) {
                                journal_revision = Some(revision);
                                versions[JOURNAL_READY] = versions[JOURNAL_READY].saturating_add(1);
                                any_changed = true;
                            }
                        }
                    }
                }
                if period {
                    // The project folders the censuses named, watched by the system; at most one
                    // `files` change a tree period, however many files a build or a checkout writes.
                    if projects.take_from(watches.iter().map(|entry| &entry.tree)) {
                        versions[FILES] = versions[FILES].saturating_add(1);
                        any_changed = true;
                    }
                }
                if any_changed {
                    *broker.state.lock().unwrap_or_else(|p|p.into_inner()) = Some(NotificationSnapshot { versions, journal_revision });
                    broker.notify.notify_waiters();
                }
            }
        }).map_err(|_| "notification_watch_unavailable")?;
        Ok(broker)
    }
    fn withdraw(&self) {
        let had_state = self.state.lock().unwrap_or_else(|p| p.into_inner()).take().is_some();
        if had_state { self.notify.notify_waiters(); }
    }
    fn snapshot(&self) -> Option<NotificationSnapshot> { *self.state.lock().unwrap_or_else(|p|p.into_inner()) }
    pub fn versions(&self) -> Option<[u64; SOURCE_COUNT]> { self.snapshot().map(|snapshot| snapshot.versions) }
    /// How many scans re-walked the whole trees since start (diagnostics).
    pub fn tree_walks(&self) -> u64 { self.tree_walks.load(std::sync::atomic::Ordering::Relaxed) }
    pub fn bind_sidecar_status(&self, status: Option<Arc<crate::sidecar_supervisor::SidecarStatus>>, demand: Option<Arc<crate::sidecar_supervisor::demand::NodeDemand>>) {
        // Native composition has no Node generation or heartbeat producer.
        // Its readiness remains the successful metadata scan in the watcher.
        self.native_producer.store(status.is_none() && demand.is_none(), std::sync::atomic::Ordering::Release);
        *self.sidecar_status.lock().unwrap_or_else(|p|p.into_inner()) = status;
        *self.node_demand.lock().unwrap_or_else(|p|p.into_inner()) = demand.as_ref().map(Arc::downgrade);
    }
    fn producer_healthy(&self) -> bool {
        if self.native_producer.load(std::sync::atomic::Ordering::Acquire) { return true }
        let health = self.producer_health.lock().unwrap_or_else(|p|p.into_inner()).clone();
        let Some(health) = health else { return true };
        let status = self.sidecar_status.lock().unwrap_or_else(|p|p.into_inner()).clone();
        let pid = status.map(|status|status.snapshot().pid);
        // A deliberately sleeping backend cannot change its in-memory state.
        // Its next launch writes process.json and invalidates all observations.
        if pid == Some(0) {
            return self.node_demand.lock().unwrap_or_else(|p|p.into_inner()).as_ref().and_then(std::sync::Weak::upgrade)
                .is_some_and(|demand|matches!(demand.phase(), crate::sidecar_supervisor::demand::DemandPhase::Dormant | crate::sidecar_supervisor::demand::DemandPhase::Sleeping));
        }
        let Ok(meta) = fs::symlink_metadata(&health) else { return false };
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 1024
            || !meta.modified().ok().and_then(|time|time.elapsed().ok()).is_some_and(|age|age <= Duration::from_secs(2)) { return false }
        let Ok(raw) = fs::read(&health) else { return false };
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&raw) else { return false };
        value["failed"] == false && value["pid"].as_u64().is_some_and(|observed|observed > 0 && pid.is_none_or(|pid|observed == pid as u64))
    }

    pub fn body(self: &Arc<Self>, jar: Arc<SessionCookieJar>, permit: tokio::sync::OwnedSemaphorePermit) -> Option<ProxyBody> {
        let versions = self.versions()?;
        let (_, session) = jar.current_bound(cookies::now_ms())?;
        let mut notified = Box::pin(Arc::clone(&self.notify).notified_owned());
        notified.as_mut().enable();
        Some(NotificationBody { broker: self.clone(), jar, session: session.opaque_id(), versions,
            sequence: 0, first: true, timer: Box::pin(tokio::time::sleep(Duration::ZERO)), notified, _permit: permit }.boxed())
    }

    pub fn for_profile(env: &BTreeMap<String, String>, settings: &Path) -> Result<Arc<Self>, &'static str> {
        let user_data = PathBuf::from(env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").ok_or("notification_profile_missing")?);
        let workspaces = PathBuf::from(env.get("CODEVALANCHE_WORKSPACE_ROOT").ok_or("notification_workspaces_missing")?);
        let agent = PathBuf::from(env.get("CODEVALANCHE_AGENT_EVENT_LOG_ROOT").ok_or("notification_journal_missing")?);
        let signals = user_data.join(".state-notifications");
        let mut specs = vec![
            WatchSpec::file(settings.to_owned(), vec![0]),
            WatchSpec::file(signals.join("updates.json"), vec![1]),
            WatchSpec::file(signals.join("process.json"), (0..SOURCE_COUNT).filter(|source| *source != JOURNAL_READY).collect()),
            WatchSpec::journal_readiness(signals.join("running.json")),
            WatchSpec::file(signals.join("automations.json"), vec![4]),
            WatchSpec::file(signals.join("automation-health.json"), vec![5]),
            WatchSpec::file(signals.join("approvals.json"), vec![6]),
            WatchSpec::file(signals.join("local-ai.json"), vec![LOCAL_AI]),
            WatchSpec::file(user_data.join("providers").join("codex-subscription").join("auth.json"), vec![CODEX_SIGN_IN]),
            WatchSpec::file(user_data.join("codex-history-separation.json"), vec![CODEX_SIGN_IN]),
            WatchSpec::tree(workspaces, vec![2, 3, 4]),
        ];
        specs.extend(WatchSpec::journal(agent, vec![2, 3, 4]));
        let broker = Self::start(specs)?;
        *broker.producer_health.lock().unwrap_or_else(|p|p.into_inner()) = Some(signals.join("producer-health.json"));
        Ok(broker)
    }
}

struct NotificationBody {
    broker: Arc<StateNotifications>, jar: Arc<SessionCookieJar>, session: uuid::Uuid,
    versions: [u64; SOURCE_COUNT], sequence: u64, first: bool,
    timer: Pin<Box<tokio::time::Sleep>>, notified: Pin<Box<tokio::sync::futures::OwnedNotified>>,
    _permit: tokio::sync::OwnedSemaphorePermit,
}
impl Body for NotificationBody {
    type Data = Bytes;
    type Error = ProxyBodyError;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let mut heartbeat_due = false;
        if !self.first {
            while self.notified.as_mut().poll(cx).is_ready() {
                self.notified = Box::pin(Arc::clone(&self.broker.notify).notified_owned());
                self.notified.as_mut().enable();
            }
            if self.timer.as_mut().poll(cx).is_ready() {
                heartbeat_due = true;
            }
        }
        if self.jar.current_bound(cookies::now_ms()).map(|(_,s)|s.opaque_id()) != Some(self.session) { return Poll::Ready(None) }
        let Some(snapshot) = self.broker.snapshot() else { return Poll::Ready(None) };
        let versions = snapshot.versions;
        let changed: Vec<_> = (0..SOURCES.len()).filter(|i|versions[*i] != self.versions[*i]).map(|i|SOURCES[i]).collect();
        let kind = if self.first { "ready" } else if !changed.is_empty() { "change" } else if heartbeat_due { "heartbeat" } else {
            return Poll::Pending;
        };
        self.first = false; self.versions = versions; self.sequence += 1;
        self.timer.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(HEARTBEAT_MS));
        let journal_revision = snapshot.journal_revision.filter(|_| kind == "change" && changed.contains(&SOURCES[JOURNAL_READY]));
        let mut wire = serde_json::json!({"type":kind,"epoch":self.broker.epoch,"sequence":self.sequence,"sources":changed});
        if let Some(revision) = journal_revision {
            wire["journalVerificationRevision"] = serde_json::Value::String(revision.to_string());
        }
        Poll::Ready(Some(Ok(Frame::data(Bytes::from(format!("data: {wire}\n\n"))))))
    }
}

/// n10 H3-a: what the system tells us about one watched tree. The census of
/// the tree stays the only judge of a change (same walk, same hash, same
/// rules for what is ignored); the system only says when to take it again.
/// Anything this cannot vouch for walks the tree once a second, as before:
/// a tree the system could not watch (missing, unsupported), a watch that
/// reported an error, a root that is now another folder, or a project folder
/// outside the tree (`workspace-root.json`) whose identity changed.
struct TreeWatch {
    root: PathBuf,
    changed: Arc<std::sync::atomic::AtomicBool>,
    failed: Arc<std::sync::atomic::AtomicBool>,
    watcher: Option<notify::RecommendedWatcher>,
    /// The root's identity when the watch was armed.
    root_identity: u64,
    /// Folders outside the tree its last census named, and their identity then.
    outside: BTreeMap<PathBuf, u64>,
    /// Tree periods since this tree was last walked.
    periods: u64,
    /// Tree periods since the last announced change, until the settling walks are done.
    quiet: Option<u64>,
}
impl TreeWatch {
    fn new(root: PathBuf) -> Self {
        Self { root, changed: Arc::new(true.into()), failed: Arc::new(false.into()), watcher: None, root_identity: 0, outside: BTreeMap::new(), periods: 0, quiet: None }
    }
    /// Called once a tree period: whether the tree must be walked now.
    fn needs_walk(&mut self) -> bool {
        use std::sync::atomic::Ordering::AcqRel;
        let root_id = identity(&self.root);
        if self.failed.swap(false, AcqRel) || (self.watcher.is_some() && root_id != self.root_identity) {
            self.watcher = None;
        }
        // The walk right after arming is a catch-up, not an announced change:
        // the watch is already on when it runs, so it needs no settling walks.
        let arming = self.watcher.is_none();
        if arming {
            self.arm(root_id);
        }
        // Read `changed` before the walk: whatever happens during it marks it again.
        let changed = self.changed.swap(false, AcqRel);
        self.periods += 1;
        self.quiet = if changed && !arming { Some(0) } else { self.quiet.map(|quiet| quiet + 1).filter(|quiet| *quiet <= SETTLING_WALKS[1]) };
        let settling = self.quiet.is_some_and(|quiet| SETTLING_WALKS.contains(&quiet));
        self.watcher.is_none() || changed || settling || self.periods >= WATCHED_TREE_WALK_PERIODS
            || self.outside.iter().any(|(folder, known)| identity(folder) != *known)
    }
    fn arm(&mut self, identity: u64) {
        use notify::Watcher;
        if !fs::symlink_metadata(&self.root).is_ok_and(|meta| meta.is_dir()) { return }
        let (root, changed, failed) = (self.root.clone(), self.changed.clone(), self.failed.clone());
        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| match event {
            // Reads (the census itself opens folders) and ignored names are not changes.
            Ok(event) if !event.need_rescan() && (matches!(event.kind, notify::EventKind::Access(_))
                || (!event.paths.is_empty() && event.paths.iter().all(|path| ignored(&root, path)))) => {}
            Ok(_) => changed.store(true, std::sync::atomic::Ordering::Release),
            Err(_) => { failed.store(true, std::sync::atomic::Ordering::Release); changed.store(true, std::sync::atomic::Ordering::Release) }
        }).and_then(|mut watcher| watcher.watch(&self.root, notify::RecursiveMode::Recursive).map(|_| watcher));
        if let Ok(watcher) = watcher {
            self.watcher = Some(watcher);
            self.root_identity = identity;
            // Whatever changed before the watch began is found by one walk now.
            self.changed.store(true, std::sync::atomic::Ordering::Release);
        }
    }
}
/// The project folders themselves. The census only hashes whether such a folder is there (it
/// never walks a project: that is the person's code, not the app's records), so the system is asked
/// to watch it and its word is enough: there is no second judge here, and none is needed, because
/// `files` only tells the page to ask again. A folder the system cannot watch (missing, a drive that
/// is gone) is simply not announced; the page keeps a slow read of its own for that case.
struct ProjectWatches {
    watchers: BTreeMap<PathBuf, ProjectWatch>,
}
struct ProjectWatch {
    armed: u64,
    changed: Arc<std::sync::atomic::AtomicBool>,
    _watcher: notify::RecommendedWatcher,
}
impl ProjectWatches {
    fn new() -> Self { Self { watchers: BTreeMap::new() } }
    /// Called once a tree period with the folders the censuses named: whether anything in them
    /// changed since the last call. Arms what is new, drops what is no longer named or was replaced.
    fn take_from<'a>(&mut self, watches: impl IntoIterator<Item = &'a Option<TreeWatch>>) -> bool {
        // On this same period needs_walk checked every identity, or a successful census
        // refreshed them. A failed census never reaches here. Borrow the verified paths.
        let folders = watches.into_iter().flatten().flat_map(|watch| &watch.outside)
            .map(|(folder, id)| (folder.as_path(), *id)).collect();
        self.take(&folders)
    }
    fn take(&mut self, folders: &BTreeMap<&Path, u64>) -> bool {
        // A delayed callback from a removed or replaced folder must not wake
        // the remaining projects. Drain every live flag on this existing pass.
        let mut changed = false;
        self.watchers.retain(|folder, watch| {
            if folders.get(folder.as_path()) != Some(&watch.armed) { return false }
            changed |= watch.changed.swap(false, std::sync::atomic::Ordering::AcqRel);
            true
        });
        for &folder in folders.keys() {
            if self.watchers.contains_key(folder) { continue }
            if let Some(watch) = Self::arm(folder) {
                self.watchers.insert(folder.to_owned(), watch);
                changed = true;
            }
        }
        changed
    }
    fn arm(folder: &Path) -> Option<ProjectWatch> {
        use notify::Watcher;
        if !fs::symlink_metadata(folder).is_ok_and(|meta| meta.is_dir()) { return None }
        let flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (root, changed) = (folder.to_path_buf(), flag.clone());
        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| match event {
            // Reads, the names the census skips (node_modules, .git, locks, temporaries) and what a
            // build writes are not changes of the project.
            Ok(event) if !event.need_rescan() && (matches!(event.kind, notify::EventKind::Access(_))
                || (!event.paths.is_empty() && event.paths.iter().all(|path| ignored(&root, path) || build_output(&root, path)))) => {}
            _ => changed.store(true, std::sync::atomic::Ordering::Release),
        }).and_then(|mut watcher| watcher.watch(folder, notify::RecursiveMode::Recursive).map(|_| watcher)).ok()?;
        Some(ProjectWatch { armed: identity(folder), changed: flag, _watcher: watcher })
    }
}
/// A path inside a folder a build fills. Only [`ProjectWatches`] asks: without it a compile announced
/// `files` every second for as long as it ran, in every project being built.
const BUILD_OUTPUT: [&str; 7] = ["target", "dist", ".next", "out", "build", "__pycache__", ".venv"];
fn build_output(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root).is_ok_and(|inside| inside.components().any(|part| BUILD_OUTPUT.iter().any(|name| part.as_os_str() == *name)))
}
/// A path inside `root` the census skips (the same names `fingerprint` skips).
fn ignored(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root).is_ok_and(|inside| inside.components().any(|part| {
        let name = part.as_os_str().to_string_lossy();
        name == ".tmp-private" || name == "node_modules" || name == ".git" || name == "worker-leases" || name.contains(".lock") || name.ends_with(".tmp")
    }))
}
/// What the census hashes about a folder it does not walk into: whether it
/// is there, a folder, a link, and which one it is.
fn identity(path: &Path) -> u64 {
    #[cfg(test)]
    h3a_tests::IDENTITY_READS.set(h3a_tests::IDENTITY_READS.get() + 1);
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            meta.file_type().is_symlink().hash(&mut hash);
            meta.is_dir().hash(&mut hash);
            meta.created().ok().hash(&mut hash);
            #[cfg(unix)] { use std::os::unix::fs::MetadataExt; meta.dev().hash(&mut hash); meta.ino().hash(&mut hash); }
        }
        Err(error) => error.kind().hash(&mut hash),
    }
    hash.finish()
}
/// One census of a tree; with a watch, it also remembers the folders outside
/// the tree that this census named.
fn census(spec: &WatchSpec, watch: Option<&mut TreeWatch>) -> Result<u64, ()> {
    let mut outside = Vec::new();
    let hash = fingerprint_into(spec, &mut outside)?;
    if let Some(watch) = watch {
        watch.outside = outside.into_iter().map(|folder| {
            let id = identity(&folder);
            (folder, id)
        }).collect();
        watch.periods = 0;
    }
    Ok(hash)
}

// Keep the plan and the pending fingerprint with their source. A partial
// census must never replace the last complete readings or advance a version.
struct WatchEntry {
    spec: WatchSpec,
    tree: Option<TreeWatch>,
    walk: bool,
    previous: u64,
    next: u64,
}

impl WatchEntry {
    fn new(spec: WatchSpec) -> Result<Self, ()> {
        let previous = fingerprint_one(&spec)?;
        let tree = spec.recursive.then(|| TreeWatch::new(spec.path.clone()));
        Ok(Self { spec, tree, walk: false, previous, next: previous })
    }
}

fn refresh(
    watches: &mut [WatchEntry],
    period: bool,
    recovering: bool,
    tree_walks: &std::sync::atomic::AtomicU64,
    versions: &mut [u64; SOURCE_COUNT],
) -> Result<bool, ()> {
    // Decide every walk before reading any file. Recovery always covers all trees.
    for entry in watches.iter_mut() {
        entry.walk = entry.tree.as_mut().is_some_and(|tree| recovering || (period && tree.needs_walk()));
    }
    if watches.iter().any(|entry| entry.walk) {
        tree_walks.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    for entry in watches.iter_mut() {
        entry.next = match entry.tree.as_mut() {
            None => fingerprint_one(&entry.spec)?,
            Some(tree) if entry.walk => census(&entry.spec, Some(tree))?,
            Some(_) => entry.previous,
        };
    }
    let mut changed = recovering;
    for entry in watches {
        if recovering || entry.previous != entry.next {
            entry.previous = entry.next;
            changed = true;
            for &source in &entry.spec.sources {
                versions[source] = versions[source].saturating_add(1);
            }
        }
    }
    Ok(changed)
}

fn fingerprint_one(spec: &WatchSpec) -> Result<u64, ()> {
    #[cfg(windows)]
    if !spec.recursive {
        if let Some(stamp) = direct_file_stamp(&spec.path) {
            let mut hash = std::collections::hash_map::DefaultHasher::new();
            spec.path.hash(&mut hash);
            match stamp {
                WatchedFile::Missing => 0u8.hash(&mut hash),
                WatchedFile::Present(len, modified, created) => {
                    len.hash(&mut hash);
                    modified.hash(&mut hash);
                    Some(created).hash(&mut hash);
                }
            }
            return Ok(hash.finish());
        }
    }
    fingerprint_into(spec, &mut Vec::new())
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "process I/O counter requires this test to run alone"]
fn windows_file_notifications_keep_the_full_fingerprint_with_one_query() {
    let fixture = tempfile::tempdir().unwrap();
    let path = fixture.path().join("signal.json");
    let spec = WatchSpec::file(path.clone(), vec![0]);
    let original = || fingerprint_into(&spec, &mut Vec::new()).unwrap();
    let absent = original();
    assert_eq!(fingerprint_one(&spec).unwrap(), absent);
    fs::write(&path, b"{}").unwrap();
    let present = original();
    assert_ne!(present, absent);
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesExW, GetFileExInfoStandard, WIN32_FILE_ATTRIBUTE_DATA,
    };
    let name: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let raw_start = h3a_tests::other_operations();
    for _ in 0..200 {
        let mut data = WIN32_FILE_ATTRIBUTE_DATA::default();
        // SAFETY: name is terminated and the output has the requested format.
        assert_ne!(unsafe { GetFileAttributesExW(name.as_ptr(), GetFileExInfoStandard, (&raw mut data).cast()) }, 0);
    }
    let raw = h3a_tests::other_operations() - raw_start;
    let legacy_start = h3a_tests::other_operations();
    for _ in 0..200 {
        assert_eq!(original(), present);
    }
    let legacy = h3a_tests::other_operations() - legacy_start;
    let before = h3a_tests::other_operations();
    for _ in 0..200 {
        assert_eq!(fingerprint_one(&spec).unwrap(), present);
    }
    let cost = h3a_tests::other_operations() - before;
    eprintln!("200 fingerprints, {cost} Windows OtherOps, direct {raw}, legacy {legacy}");
    assert!(cost < raw.min(400) + 100 && cost < legacy);
    fs::write(&path, b"{ }").unwrap();
    assert_ne!(fingerprint_one(&spec).unwrap(), present);
    assert_eq!(fingerprint_one(&spec).unwrap(), original());
}
fn fingerprint_into(spec: &WatchSpec, outside: &mut Vec<PathBuf>) -> Result<u64, ()> {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    let mut budget = MAX_ENTRIES;
    let mut visited = BTreeSet::new();
    fingerprint(&spec.path, spec.recursive, &mut hash, &mut budget, &mut visited, outside, spec.separate_child, None)?;
    Ok(hash.finish())
}

#[cfg(not(windows))]
type DirectoryKey = PathBuf;
#[cfg(windows)]
type DirectoryKey = (u64, u64);

#[cfg(windows)]
fn directory_key(path: &Path) -> Result<DirectoryKey, ()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT,
    };
    // Enumerating a parent is only a hint. Check the directory itself again
    // without following junctions, and keep physical cycle detection.
    let file = fs::OpenOptions::new().access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path).map_err(|_| ())?;
    let (id, flags) = codevalanche_contained_fs::hard_link::file_identity_and_attributes(&file)
        .map_err(|_| ())?;
    if id.1 == 0 || flags & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != FILE_ATTRIBUTE_DIRECTORY {
        return Err(());
    }
    Ok(id)
}

fn fingerprint(path: &Path, recursive: bool, hash: &mut impl Hasher, budget: &mut usize, visited: &mut BTreeSet<DirectoryKey>, outside: &mut Vec<PathBuf>, separate_child: Option<&str>, enumerated_dir: Option<fs::Metadata>) -> Result<(), ()> {
    if *budget == 0 { return Err(()) }
    *budget -= 1;
    path.hash(hash);
    let meta = match enumerated_dir.map(Ok).unwrap_or_else(|| fs::symlink_metadata(path)) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => { 0u8.hash(hash); return Ok(()) },
        Err(_) => return Err(()),
    };
    // Links are never traversed. An unsupported layout must keep legacy reads.
    if meta.file_type().is_symlink() { return Err(()) }
    if meta.is_dir() && recursive {
        #[cfg(not(windows))]
        let key = path.canonicalize().map_err(|_|())?;
        #[cfg(windows)]
        let key = directory_key(path)?;
        if !visited.insert(key) { return Err(()) }
        let mut entries = fs::read_dir(path).map_err(|_|())?.collect::<Result<Vec<_>,_>>().map_err(|_|())?;
        entries.sort_by_key(|entry|entry.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if separate_child == Some(name.as_str()) { continue }
            // A run's worker rewrites its lease every 500 ms as proof of life;
            // observing it re-read unread, running and automations twice a
            // second for the whole run and kept Node awake. Start and end of a
            // run are written to the journal, which stays observed.
            if name == ".tmp-private" || name == "node_modules" || name == ".git" || name == "worker-leases" || name.contains(".lock") || name.ends_with(".tmp") { continue }
            let kind = entry.file_type().map_err(|_|())?;
            if kind.is_dir() || name.ends_with(".json") || name.ends_with(".jsonl") {
                #[cfg(windows)]
                let enumerated = if kind.is_dir() { Some(entry.metadata().map_err(|_| ())?) } else { None };
                #[cfg(not(windows))]
                let enumerated = None;
                fingerprint(&entry.path(), true, hash, budget, visited, outside, None, enumerated)?;
            }
        }
    } else {
        meta.len().hash(hash);
        meta.modified().map_err(|_|())?.hash(hash);
        meta.created().ok().hash(hash);
        #[cfg(unix)] { use std::os::unix::fs::MetadataExt; meta.dev().hash(hash); meta.ino().hash(hash); }
        // Legacy external metadata is observed too; no project data is read or
        // modified. The pointer only adds a metadata directory to this census.
        if recursive && path.file_name().is_some_and(|n| n == "workspace-root.json") {
            if meta.len() > 65_536 { return Err(()) }
            let value: serde_json::Value = serde_json::from_slice(&fs::read(path).map_err(|_|())?).map_err(|_|())?;
            if value["schemaVersion"] != 2 {
                // Unknown legacy layouts cannot establish complete coverage.
                return Err(());
            }
            let root = value["rootDir"].as_str().map(PathBuf::from).filter(|root|root.is_absolute()).ok_or(())?;
            root.hash(hash);
            outside.push(root.clone());
            match fs::symlink_metadata(&root) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() { return Err(()) }
                    meta.is_dir().hash(hash);
                    meta.created().ok().hash(hash);
                    #[cfg(unix)] { use std::os::unix::fs::MetadataExt; meta.dev().hash(hash); meta.ino().hash(hash); }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => { 0u8.hash(hash); }
                Err(_) => return Err(()),
            }
        }
    }
    Ok(())
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "process I/O counter requires this test to run alone"]
fn periodic_receipt_census_checks_every_directory_without_resolving_every_path() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let mut paths = Vec::new();
    for index in 0..256 {
        let path = root.join(format!("{index:064x}"));
        fs::create_dir(&path).unwrap();
        paths.push(path);
    }
    let spec = WatchSpec::tree(root.to_owned(), vec![2,3,4]);
    let start = h3a_tests::other_operations();
    for path in &paths {
        assert!(fs::symlink_metadata(path).unwrap().is_dir());
        std::hint::black_box(path.canonicalize().unwrap());
        assert_eq!(fs::read_dir(path).unwrap().count(), 0);
    }
    let old = h3a_tests::other_operations() - start;
    let start = h3a_tests::other_operations();
    let baseline = fingerprint_one(&spec).unwrap();
    let measured = h3a_tests::other_operations() - start;
    eprintln!("256 directories previous={old} census={measured} OtherOps");
    let mut expected = std::collections::hash_map::DefaultHasher::new();
    root.hash(&mut expected);
    for path in &paths { path.hash(&mut expected); }
    assert_eq!(baseline, expected.finish());
    let receipt = paths.last().unwrap().join("receipt.json");
    fs::write(&receipt, b"{}").unwrap();
    let one = fingerprint_one(&spec).unwrap();
    assert_ne!(one, baseline);
    fs::write(&receipt, b"{ }").unwrap();
    assert_ne!(fingerprint_one(&spec).unwrap(), one);
    assert!(measured * 4 < old * 3);
}

#[cfg(all(test, windows))]
#[test]
#[ignore = "process I/O counter requires this test to run alone"]
fn journal_event_does_not_rescan_untouched_steering_receipts() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let journal = root.join("agent");
    let receipts = journal.join("steer-receipts-v1");
    fs::create_dir(root.join("workspaces")).unwrap();
    for index in 0..256 {
        fs::create_dir_all(receipts.join(format!("{index:064x}"))).unwrap();
    }
    let broker = native_profile(root);
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while broker.tree_walks() == 0 {
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    thread::sleep(Duration::from_millis(350));
    let change = |path: PathBuf| {
        let before = broker.versions().unwrap();
        let start = h3a_tests::other_operations();
        fs::write(path, b"{}").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            let after = broker.versions().unwrap();
            if (2..=4).all(|n| after[n] > before[n]) { return h3a_tests::other_operations() - start; }
            assert!(std::time::Instant::now() < deadline, "missing notification");
            thread::sleep(Duration::from_millis(10));
        }
    };
    let events = change(journal.join("events.jsonl"));
    let steering = change(receipts.join(format!("{:064x}", 2)).join("receipt.json"));
    eprintln!("journal={events}, receipt={steering} OtherOps");
    assert!(events * 2 < steering, "unrelated change walked the receipt store");
}
