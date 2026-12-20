//! Only Node's regenerable V8 compile cache under managed ACP homes. Runs
//! after session admission, outside startup and the request thread.
use std::fs;
use std::io::Read;
use codevalanche_platform::cache_file;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, OnceLock};

#[path = "npm_cache.rs"]
pub(crate) mod npm;

pub(super) const MAX_BYTES: u64 = 128 * 1024 * 1024;
pub(super) const MAX_FILES: usize = 4096;
const MAX_INSPECTED: usize = 32_768;
const MAX_VERSIONS: usize = 64;
const MAX_DISCARDS: usize = 4096;

pub(super) fn schedule(user_data: &Path, connection: &str) {
    if !cache_file::SUPPORTED {
        return;
    }
    // The session has already checked the connection UUID. Never accept a
    // cache directory from a CLI, package environment or project.
    static WORK: OnceLock<Option<mpsc::SyncSender<PathBuf>>> = OnceLock::new();
    let worker = WORK.get_or_init(|| {
        let (send, receive) = mpsc::sync_channel::<PathBuf>(8);
        std::thread::Builder::new()
            .name("compile-cache".into())
            .spawn(move || {
                let mut last: Option<(PathBuf, std::time::Instant)> = None;
                while let Ok(path) = receive.recv() {
                    let mut pending = std::collections::BTreeSet::from([path]);
                    pending.extend(receive.try_iter().take(8));
                    for root in pending {
                        trim(&root, MAX_BYTES, MAX_FILES);
                        let Some(homes) = root.parent().and_then(Path::parent) else {
                            continue;
                        };
                        if last
                            .as_ref()
                            .is_some_and(|(path, when)| path == homes && when.elapsed() < INTERVAL)
                        {
                            continue;
                        }
                        trim_connections(homes, TOTAL_BYTES, TOTAL_FILES);
                        last = Some((homes.to_owned(), std::time::Instant::now()));
                    }
                }
            })
            .ok()
            .map(|_| send)
    });
    if let Some(worker) = worker {
        let _ = worker.try_send(
            user_data
                .join("acp-homes")
                .join(connection)
                .join("node-compile-cache"),
        );
    }
}

fn version(name: &str) -> bool {
    let Some((numbers, suffix)) = name.strip_prefix('v').and_then(|v| v.split_once('-')) else {
        return false;
    };
    let Some((arch, hash)) = suffix.split_once('-') else {
        return false;
    };
    let mut parts = numbers.as_bytes().split(|&b| b == b'.');
    matches!(arch, "x64" | "arm64" | "ia32")
        && hex(hash, 8)
        && (0..3).all(|_| {
            parts.next().is_some_and(|part| {
                (1..=3).contains(&part.len()) && part.iter().all(u8::is_ascii_digit)
            })
        })
        && parts.next().is_none()
}

fn hex(name: &str, len: usize) -> bool {
    name.len() == len
        && name
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) struct Candidate {
    pub(super) path: PathBuf,
    pub(super) bytes: u64,
    pub(super) modified: u64,
}

impl Candidate {
    pub(super) fn discard(&self) -> bool {
        cache_file::discard(&self.path, |file, meta| {
            if meta.len() != self.bytes || cache_file::modified(meta) != Some(self.modified) {
                return false;
            }
            // Only the known Node binary framing, payload length and V8
            // signature. Older or unfamiliar formats are never removed.
            let mut header = [0; 24];
            file.read_exact(&mut header).is_ok()
                && header[..4] == 0x8adfdbb2u32.to_le_bytes()
                && header[8..12] == ((self.bytes - 20) as u32).to_le_bytes()
                && header[20..24] == 0xc0de0689u32.to_le_bytes()
        })
    }
}

pub(super) fn claim(root: &Path) -> Option<fs::File> {
    // Hold one empty claim for the snapshot *and* eviction. Two engines
    // counting the same excess must not each evict a full batch.
    let configure = cache_file::claim_options()?;
    let lock = codevalanche_fs_journal::atomic::open_with_options(
        &root.join(".codevalanche-trim.lock"),
        |options| {
            options
                .read(true)
                .write(true)
                .create(true)
                .truncate(false);
            configure(options);
        },
    )
    .ok()?;
    if !lock
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() == 0 && cache_file::local(&m))
    {
        return None;
    }
    Some(lock)
}

// The per-connection cap alone would permit 128 GiB across 1024 connections.
// Visit only the fixed cache child of a managed home. Cold homes participate
// even when their own session is not opened this time.
const TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const TOTAL_FILES: usize = 16_384;
const MAX_HOMES: usize = 1024;
const MAX_PINS: usize = 1024;
const INTERVAL: std::time::Duration = std::time::Duration::from_secs(15 * 60);

pub(super) fn trim_connections(homes: &Path, max_bytes: u64, max_files: usize) {
    let Some(_held) = cache_file::pin(homes) else {
        return;
    };
    let Ok(dirs) = fs::read_dir(homes) else {
        return;
    };
    let mut batch = Batch::default();
    for dir in dirs.take(MAX_HOMES).flatten() {
        let Ok(name) = dir.file_name().into_string() else {
            continue;
        };
        if !super::store::instance_id(&serde_json::Value::String(name)) {
            continue;
        }
        let Some(home) = cache_file::pin_one(&dir.path()) else {
            continue;
        };
        let root = dir.path().join("node-compile-cache");
        let Some(cache) = cache_file::pin_one(&root) else {
            continue;
        };
        if batch.collect(&root) {
            batch.held.extend([home, cache]);
        }
        if batch.full() {
            break;
        }
    }
    batch.enforce(max_bytes, max_files);
}

pub(super) fn trim(root: &Path, max_bytes: u64, max_files: usize) {
    let Some(_held) = cache_file::pin(root) else {
        return;
    };
    let mut batch = Batch::default();
    batch.collect(root);
    batch.enforce(max_bytes, max_files);
}

#[derive(Default)]
struct Batch {
    // All contributing directories and exclusive claims stay pinned until
    // disposal. Competing engines skip a cache if already claimed.
    held: Vec<fs::File>,
    entries: Vec<Candidate>,
    inspected: usize,
    bytes: u64,
}

impl Batch {
    fn full(&self) -> bool {
        self.inspected >= MAX_INSPECTED || self.held.len() >= MAX_PINS
    }

    fn collect(&mut self, root: &Path) -> bool {
        let Some(lock) = claim(root) else {
            return false;
        };
        let Ok(buckets) = fs::read_dir(root) else {
            return false;
        };
        let start = self.entries.len();
        for bucket in buckets.take(MAX_VERSIONS).flatten() {
            if !bucket.file_name().to_str().is_some_and(version) {
                continue;
            }
            let Some(dir) = cache_file::pin_one(&bucket.path()) else {
                continue;
            };
            let Ok(files) = fs::read_dir(bucket.path()) else {
                continue;
            };
            let before = self.entries.len();
            for result in files.take(MAX_INSPECTED - self.inspected) {
                self.inspected += 1;
                let Ok(file) = result else { continue };
                if !file.file_name().to_str().is_some_and(|name| hex(name, 8)) {
                    continue;
                }
                // On Windows DirEntry carries this metadata: no per-file open
                // until the cache exceeds one of its two limits.
                let Ok(meta) = file.metadata() else { continue };
                if !meta.is_file()
                    || !cache_file::local(&meta)
                    || !(24..=u32::MAX as u64).contains(&meta.len())
                {
                    continue;
                }
                let Some(modified) = cache_file::modified(&meta) else { continue };
                self.bytes += meta.len();
                self.entries.push(Candidate {
                    path: file.path(),
                    bytes: meta.len(),
                    modified,
                });
            }
            if self.entries.len() > before {
                self.held.push(dir);
            }
            if self.full() {
                break;
            }
        }
        if self.entries.len() == start {
            return false;
        }
        self.held.push(lock);
        true
    }

    fn enforce(self, max_bytes: u64, max_files: usize) {
        let Self {
            held: _held,
            mut entries,
            mut bytes,
            ..
        } = self;
        let mut count = entries.len();
        if count <= max_files && bytes <= max_bytes {
            return;
        }
        entries.sort_unstable_by(|a, b| {
            a.modified
                .cmp(&b.modified)
                .then_with(|| a.path.cmp(&b.path))
        });
        for entry in entries.into_iter().take(MAX_DISCARDS) {
            if count <= max_files && bytes <= max_bytes {
                break;
            }
            if entry.discard() {
                count -= 1;
                bytes -= entry.bytes;
            }
        }
    }
}

#[test]
fn disk_budget_version_accepts_only_the_node_bucket_grammar() {
    let grammar = regex::Regex::new(
        r"^v[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-(x64|arm64|ia32)-[0-9a-f]{8}$",
    ).unwrap();
    for major in ["", "0", "24", "001", "1000", "１", "+1"] {
        for rest in ["1.2", "000.999", "0", "0.0.0", "00.", ".0", "1234.1", "1.1234"] {
            for arch in ["x64", "arm64", "ia32", "", "x86", "X64", "x64-"] {
                for hash in ["cf738c9d", "00000000", "abcdef0", "abcdef012", "A1234f56", "abcdef0\n"] {
                    let name = format!("v{major}.{rest}-{arch}-{hash}");
                    assert_eq!(version(&name), grammar.is_match(&name), "{name:?}");
                }
            }
        }
    }
    for name in ["", "V1.2.3-x64-00000000", "1.2.3-x64-00000000", "v1.2.3-x64-00000000\n"] {
        assert!(!version(name));
    }
}
