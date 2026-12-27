//! Settings > Storage and the low-disk warning (Maintainer, 8 Nov 2026: "like
//! Claude's Storage"). What Codevalanche keeps on this computer, by category,
//! and how much room is left on the drive that holds it.
//!
//! READ ONLY. Nothing here deletes, moves or opens a file for writing. Links,
//! junctions and other reparse points are never followed, so another tree's
//! bytes cannot appear as the app's usage. A walk that runs past its time
//! budget stops and says so (`partial`) instead of holding the route.
use serde::Serialize;
use std::path::Path;
use std::time::{Duration, Instant};

/// Below this many free bytes on the profile's drive the Studio warns
/// ("Low disk space: 9.8 GB free", as Claude does).
pub const LOW_DISK_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// How many of a category's largest folders the dialog names.
pub const TOP_ITEMS: usize = 5;
/// The longest one full measurement may walk.
pub const WALK_BUDGET: Duration = Duration::from_secs(20);

/// Where a worktree checkout lives inside a project (codevalanche-projects).
const WORKTREES_DIR: &str = ".creator-worktrees";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Category {
    /// Projects, conversations, missions and the agents' run history.
    Conversations,
    /// The CLIs' own sessions, undo snapshots and git worktrees.
    Sessions,
    /// Local models, the engine, voices, harnesses and downloaded updates.
    Runtime,
    /// Web caches, logs, diagnostics and temporary files.
    Caches,
    /// Settings, sign-in and everything else the app keeps.
    Other,
}

impl Category {
    pub const ALL: [Category; 5] = [
        Category::Conversations,
        Category::Sessions,
        Category::Runtime,
        Category::Caches,
        Category::Other,
    ];
    pub fn id(self) -> &'static str {
        match self {
            Category::Conversations => "conversations",
            Category::Sessions => "sessions",
            Category::Runtime => "runtime",
            Category::Caches => "caches",
            Category::Other => "other",
        }
    }
    fn index(self) -> usize {
        Category::ALL.iter().position(|c| *c == self).unwrap_or(4)
    }
}

const CONVERSATIONS: &[&str] = &[
    "agent-turns",
    "turn-rechecks",
    "codevalanche-store",
    "generated-images",
    "audit-chain",
    "ai-usage-ledger",
    "automation-delivery",
    "context-os",
    "claude-threads.json",
    "activity-notifications.json",
    ".creator-agent-log-anchors",
    ".state-notifications",
];
const CONVERSATION_PREFIXES: &[&str] = &[
    ".creator-workspaces",
    "agent-events",
    "dev-agent-events",
    "mobile-live-agent-events",
];
const SESSIONS: &[&str] = &[
    "fs-journal",
    "codex-api-key-homes",
    "codex-local-homes",
    ".native-codex-metadata",
    "claude-local-sessions",
    "claude-parked-work",
    "pty-transcripts",
    "session-recovery",
    "provider-continuations",
];
const RUNTIME: &[&str] = &[
    "codevalanche-models",
    "codevalanche-engine",
    "creator-models",
    "creator-engine",
    "codevalanche-natural-voices",
    "creator-speech-models",
    "runtime-packs",
    "harnesses",
    "harness-manifest",
    "harness-private",
    "model-index-cache",
    "updates",
];
const CACHES: &[&str] = &[
    "cache",
    "code cache",
    "gpucache",
    "dawngraphitecache",
    "dawnwebgpucache",
    "grshadercache",
    "shadercache",
    "webview2",
    "ebwebview",
    "service worker",
    "shared dictionary",
    "blob_storage",
    "network",
    "logs",
    "diagnostics",
    "computer-use",
    "crash-dumps",
    "crashdumps",
    "crashpad",
    "tmp",
    "temp",
    ".tmp-private",
    "import-tmp",
];

/// The category of one top-level entry of the profile folder.
pub fn classify(name: &str) -> Category {
    let lower = name.to_lowercase();
    let lower = lower.as_str();
    if CONVERSATIONS.contains(&lower) || CONVERSATION_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        Category::Conversations
    } else if SESSIONS.contains(&lower) {
        Category::Sessions
    } else if RUNTIME.contains(&lower) {
        Category::Runtime
    } else if CACHES.contains(&lower) || lower.ends_with(".log") || lower.ends_with(".tmp") {
        Category::Caches
    } else {
        Category::Other
    }
}

/// A link, a junction or any other reparse point: never walked, never counted.
fn is_link(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

struct Walk {
    deadline: Instant,
    partial: bool,
    /// Bytes per category.
    bytes: [u64; 5],
    /// Named folders per category: (name, bytes).
    items: [Vec<(String, u64)>; 5],
    worktrees: u64,
}

impl Walk {
    /// Bytes of every regular file under `path`. Worktree checkouts found on
    /// the way are reported to `on_worktree` and left out of the sum.
    fn size(&mut self, path: &Path, on_worktree: &mut dyn FnMut(&mut Walk, String, u64)) -> u64 {
        let Ok(metadata) = std::fs::symlink_metadata(path) else { return 0 };
        if is_link(&metadata) {
            return 0;
        }
        if metadata.is_file() {
            return metadata.len();
        }
        if !metadata.is_dir() {
            return 0;
        }
        let Ok(entries) = std::fs::read_dir(path) else { return 0 };
        let mut total = 0u64;
        for entry in entries.flatten() {
            if Instant::now() >= self.deadline {
                self.partial = true;
                break;
            }
            let child = entry.path();
            if entry.file_name().to_string_lossy().eq_ignore_ascii_case(WORKTREES_DIR) {
                self.worktrees_in(&child, on_worktree);
                continue;
            }
            total = total.saturating_add(self.size(&child, on_worktree));
        }
        total
    }

    fn worktrees_in(&mut self, dir: &Path, on_worktree: &mut dyn FnMut(&mut Walk, String, u64)) {
        let Ok(metadata) = std::fs::symlink_metadata(dir) else { return };
        if is_link(&metadata) || !metadata.is_dir() {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let bytes = self.size(&entry.path(), on_worktree);
            on_worktree(self, name, bytes);
        }
    }
}

fn record_worktree(walk: &mut Walk, name: String, bytes: u64) {
    let at = Category::Sessions.index();
    walk.worktrees += 1;
    walk.bytes[at] = walk.bytes[at].saturating_add(bytes);
    walk.items[at].push((name, bytes));
}

/// Free and total bytes of the drive that holds `path`.
#[cfg(windows)]
pub fn disk_space(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide = path.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (mut available, mut total) = (0u64, 0u64);
    // SAFETY: NUL-terminated path and valid output pointers for the call.
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, std::ptr::null_mut()) };
    (ok != 0).then_some((available, total))
}
#[cfg(unix)]
// The field types differ between Linux and macOS.
#[allow(clippy::unnecessary_cast)]
pub fn disk_space(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: libc fills a properly allocated statvfs and reads a C string.
    if unsafe { libc::statvfs(name.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return None;
    }
    let stat = unsafe { stat.assume_init() };
    let unit = stat.f_frsize as u64;
    if unit == 0 {
        return None;
    }
    Some((stat.f_bavail as u64 * unit, stat.f_blocks as u64 * unit))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageDisk {
    pub free_bytes: u64,
    pub total_bytes: u64,
    pub low: bool,
}

#[derive(Serialize)]
pub struct DiskAnswer {
    pub ok: bool,
    pub disk: Option<StorageDisk>,
}

#[derive(Clone, Serialize)]
pub struct StorageItem {
    pub name: String,
    pub bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCategory {
    pub id: String,
    pub bytes: u64,
    pub item_count: usize,
    pub items: Vec<StorageItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktrees: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageReport {
    pub ok: bool,
    pub checked_at_ms: i64,
    pub profile_path: String,
    pub total_bytes: u64,
    pub partial: bool,
    pub categories: Vec<StorageCategory>,
    pub disk: Option<StorageDisk>,
}

/// The disk part every answer carries; `free` and `total` as measured.
pub fn disk_value(space: Option<(u64, u64)>) -> Option<StorageDisk> {
    space.map(|(free, total)| StorageDisk { free_bytes: free, total_bytes: total, low: free < LOW_DISK_BYTES })
}

/// The whole measurement the Storage dialog shows.
///
/// `extra_runtime` is a model store kept outside the profile (the
/// `CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE` override), counted as runtime.
pub fn measure(profile: &Path, extra_runtime: Option<&Path>, now_ms: i64, budget: Duration) -> StorageReport {
    let mut walk = Walk {
        deadline: Instant::now() + budget,
        partial: false,
        bytes: [0; 5],
        items: Default::default(),
        worktrees: 0,
    };
    let mut on_worktree = record_worktree;
    if let Ok(entries) = std::fs::read_dir(profile) {
        for entry in entries.flatten() {
            if Instant::now() >= walk.deadline {
                walk.partial = true;
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let category = classify(&name);
            let bytes = walk.size(&entry.path(), &mut on_worktree);
            let at = category.index();
            walk.bytes[at] = walk.bytes[at].saturating_add(bytes);
            if bytes > 0 {
                walk.items[at].push((name, bytes));
            }
        }
    }
    if let Some(store) = extra_runtime {
        if !store.starts_with(profile) {
            let bytes = walk.size(store, &mut on_worktree);
            let at = Category::Runtime.index();
            walk.bytes[at] = walk.bytes[at].saturating_add(bytes);
            if bytes > 0 {
                let name = store.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                walk.items[at].push((name, bytes));
            }
        }
    }
    let categories: Vec<StorageCategory> = Category::ALL
        .iter()
        .map(|category| {
            let at = category.index();
            let mut items = std::mem::take(&mut walk.items[at]);
            items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let count = items.len();
            items.truncate(TOP_ITEMS);
            StorageCategory {
                id: category.id().to_owned(),
                bytes: walk.bytes[at],
                item_count: count,
                items: items.into_iter().map(|(name, bytes)| StorageItem { name, bytes }).collect(),
                worktrees: (*category == Category::Sessions).then_some(walk.worktrees),
            }
        })
        .collect();
    StorageReport {
        ok: true,
        checked_at_ms: now_ms,
        profile_path: profile.to_string_lossy().into_owned(),
        total_bytes: walk.bytes.iter().fold(0u64, |sum, b| sum.saturating_add(*b)),
        partial: walk.partial,
        categories,
        disk: disk_value(disk_space(profile)),
    }
}

#[cfg(test)]
#[path = "storage_usage_tests.rs"]
mod tests;
