use super::session::{prepare_for, Scope};
use super::disk_cache::*;
use std::path::{Path, PathBuf};
#[path = "../acp_setup/package_cache_tests.rs"]
mod package_cache_tests;
use std::fs::{self, File};
use std::io::Write;
use std::time::{Duration, Instant};

const ID: &str = "cvconn_00000000-0000-4000-8000-000000000001";
const BUCKET: &str = "v24.18.1-x64-cf738c9d";

fn open_session(root: &Path) {
    prepare_for(
        root,
        &Scope {
            workspace_id: "workspace",
            conversation_id: "conversation",
            workspace_root: root,
            connection_id: ID,
            actor_kind: "local_user",
            actor_id: "fixture",
            account_id: None,
        },
        "pi",
    )
    .unwrap();
}

fn entry(path: &Path, len: u32) {
    let mut file = File::create_new(path).unwrap();
    // Node v24 cache header and V8 payload signature. Payload bytes are synthetic.
    for field in [0x8adfdbb2, 22, len - 20, 0xc7b07e7f, 0xc299290f, 0xc0de0689] {
        file.write_all(&field.to_le_bytes()).unwrap();
    }
    file.set_len(len.into()).unwrap();
}

fn wait_until(done: impl Fn() -> bool) {
    let started = Instant::now();
    while !done() && started.elapsed() < Duration::from_secs(8) {
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn disk_budget_session_reopens_prune_only_idle_compile_cache_entries() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let cache = root.join("acp-homes").join(ID).join("node-compile-cache");
    let bucket = cache.join(BUCKET);
    fs::create_dir_all(&bucket).unwrap();
    let unrelated = bucket.join("deadbeef");
    fs::write(&unrelated, b"not bytecode").unwrap();
    let history = cache.parent().unwrap().join("history.json");
    fs::write(&history, b"sentinel").unwrap();
    let held = bucket.join("00000000");
    let size = 48 * 1024 * 1024;
    entry(&held, size);
    let lock = File::open(&held).unwrap();
    for i in 1..=3 {
        entry(&bucket.join(format!("{i:08x}")), size);
    }
    let count = || {
        fs::read_dir(&bucket)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|file| file.metadata().is_ok_and(|m| m.len() == u64::from(size)))
            .count()
    };
    open_session(root);
    wait_until(|| count() == 2);
    eprintln!("four 48 MiB entries, one open: {} retained", count());
    assert_eq!(count(), 2);
    assert!(held.exists());
    drop(lock);
    for i in 4..=6 {
        entry(&bucket.join(format!("{i:08x}")), size);
        open_session(root);
        wait_until(|| count() == 2);
        assert_eq!(count(), 2);
    }
    assert_eq!(fs::read(unrelated).unwrap(), b"not bytecode");
    assert_eq!(fs::read(history).unwrap(), b"sentinel");
}

#[test]
fn disk_budget_counts_across_versions_and_leaves_foreign_files_alone() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("node-compile-cache");
    let a = cache.join(BUCKET);
    let b = cache.join("v24.18.2-arm64-01234567");
    let foreign = cache.join("not-a-version");
    for folder in [&a, &b, &foreign] {
        fs::create_dir_all(folder).unwrap();
    }
    entry(&foreign.join("11223344"), 64);
    entry(&a.join("notes.md"), 64);
    for id in 0..64 {
        entry(
            &(if id % 2 == 0 { &a } else { &b }).join(format!("{id:08x}")),
            64,
        );
    }
    let count = || {
        [&a, &b]
            .into_iter()
            .map(|d| fs::read_dir(d).unwrap().count())
            .sum::<usize>()
    };
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| trim(&cache, u64::MAX, 10));
        }
    });
    eprintln!(
        "8 concurrent sweeps over 64 files: {} entries after trim",
        count() - 1
    );
    assert_eq!(count(), 11);
    assert!(a.join("notes.md").exists());
    assert!(foreign.join("11223344").exists());
    trim(&cache, 64 * 3, 10);
    assert_eq!(count(), 4);
}

#[test]
fn disk_budget_preserves_unknown_content_links_readers_and_replacements() {
    let dir = tempfile::tempdir().unwrap();
    let bucket = dir.path().join(BUCKET);
    fs::create_dir(&bucket).unwrap();
    let shared = bucket.join("00000000");
    entry(&shared, 64);
    let handle = File::open(&shared).unwrap();
    let linked = bucket.join("00000001");
    entry(&linked, 64);
    fs::hard_link(&linked, dir.path().join("outside")).unwrap();
    let unrelated = bucket.join("00000002");
    fs::write(&unrelated, [5; 64]).unwrap();
    let changed = bucket.join("00000003");
    entry(&changed, 64);
    let candidate = Candidate {
        path: changed.clone(),
        bytes: 64,
        modified: codevalanche_platform::cache_file::modified(&fs::metadata(&changed).unwrap()).unwrap(),
    };
    fs::write(&changed, [9; 100]).unwrap();
    assert!(!candidate.discard());
    trim(dir.path(), 0, 0);
    assert_eq!(fs::read_dir(&bucket).unwrap().count(), 4);
    drop(handle);
    trim(dir.path(), 0, 0);
    assert!(!shared.exists());
    assert_eq!(fs::read_dir(&bucket).unwrap().count(), 3);
    assert_eq!(fs::read(&unrelated).unwrap(), [5; 64]);
}

#[test]
fn disk_budget_junction_cannot_redirect_a_sweep() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let cache = root.join("node-compile-cache");
    let outside = root.join("outside");
    fs::create_dir(&cache).unwrap();
    fs::create_dir_all(outside.join(BUCKET)).unwrap();
    let victim = outside.join("11112222");
    let nested = outside.join(BUCKET).join("11112222");
    entry(&victim, 64);
    entry(&nested, 64);
    let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    assert!(std::process::Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:P16_LINK -Target $env:P16_TARGET | Out-Null"])
        .env("P16_LINK", cache.join(BUCKET))
        .env("P16_TARGET", &outside)
        .status().unwrap().success());
    trim(&cache, 0, 0);
    trim(&cache.join(BUCKET), 0, 0);
    assert!(victim.is_file() && nested.is_file());
}

#[test]
fn disk_budget_real_node_rebuilds_evicted_bytecode_on_restart() {
    let node = PathBuf::from(
        std::env::var_os("P16_NODE")
            .or_else(|| std::env::var_os("FN3_TEST_NODE"))
            .or_else(|| std::env::var_os("FN3_NODE"))
            .expect("supply the pinned Node v24.18.1 via P16_NODE or FN3_NODE"),
    );
    assert!(node.is_absolute());
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("node-compile-cache");
    for i in 0..32 {
        fs::write(
            dir.path().join(format!("part{i}.cjs")),
            format!("module.exports = {i};"),
        )
        .unwrap();
    }
    fs::write(
        dir.path().join("run.cjs"),
        "if (process.version !== 'v24.18.1') throw Error(process.version); for (let i=0;i<32;i++) if (require('./part'+i+'.cjs') !== i) throw Error('bad exports');",
    )
    .unwrap();
    for pass in 0..5 {
        let status = std::process::Command::new(&node)
            .arg("run.cjs")
            .current_dir(dir.path())
            .env_clear()
            .env("SystemRoot", std::env::var_os("SystemRoot").unwrap())
            .env("NODE_COMPILE_CACHE", &cache)
            .env("TEMP", dir.path())
            .env("TMP", dir.path())
            .status()
            .unwrap();
        assert!(status.success());
        let bucket = fs::read_dir(&cache)
            .unwrap()
            .flatten()
            .find(|e| e.path().is_dir())
            .unwrap()
            .path();
        let stats = || {
            fs::read_dir(&bucket)
                .unwrap()
                .flatten()
                .fold((0usize, 0u64), |(n, bytes), file| {
                    (n + 1, bytes + file.metadata().unwrap().len())
                })
        };
        let before = stats();
        assert!(before.0 >= 32);
        trim(&cache, 8192, 8);
        let after = stats();
        eprintln!("Node restart {pass}: {before:?} -> {after:?}");
        assert_eq!(after.0, 8);
        assert!(after.1 <= 8192);
    }
}

#[test]
fn disk_budget_sparse_gib_load_catches_up_after_the_reader_closes() {
    let temp = tempfile::tempdir().unwrap();
    let bucket = temp.path().join(BUCKET);
    fs::create_dir(&bucket).unwrap();
    let bytes = 64 * 1024 * 1024u32;
    let make = |i| sparse_entry(bucket.join(format!("{i:08x}")), bytes);
    let first = make(0);
    let held = File::open(&first).unwrap();
    for i in 1..24 {
        make(i);
    }
    let stats = || {
        fs::read_dir(&bucket)
            .unwrap()
            .flatten()
            .fold((0usize, 0u64), |(n, bytes), file| {
                (n + 1, bytes + file.metadata().unwrap().len())
            })
    };
    assert_eq!(stats(), (24, 1536 * 1024 * 1024));
    for pass in 0..4 {
        if pass > 0 {
            for i in 0..6 {
                make(pass * 100 + i);
            }
        }
        let before = stats();
        trim(temp.path(), MAX_BYTES, MAX_FILES);
        eprintln!("sparse pass {pass}: {before:?} -> {:?}", stats());
        assert_eq!(stats(), (2, MAX_BYTES));
        assert!(first.is_file());
    }
    drop(held);
    make(500);
    trim(temp.path(), MAX_BYTES, MAX_FILES);
    assert_eq!(stats(), (2, MAX_BYTES));
    assert!(!first.exists());
}

fn sparse_entry(path: PathBuf, bytes: u32) -> PathBuf {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::{Ioctl::FSCTL_SET_SPARSE, IO::DeviceIoControl};
    let mut file = File::create_new(&path).unwrap();
    let mut written = 0;
    assert_ne!(
        // SAFETY: File::create_new owns a synchronous handle until this call returns.
        // FSCTL_SET_SPARSE accepts zero-length null buffers. The bytes-written
        // pointer refers to a live, writable DWORD and no OVERLAPPED is needed.
        unsafe {
            DeviceIoControl(
                file.as_raw_handle(),
                FSCTL_SET_SPARSE,
                std::ptr::null(),
                0,
                std::ptr::null_mut(),
                0,
                &mut written,
                std::ptr::null_mut(),
            )
        },
        0
    );
    for field in [
        0x8adfdbb2,
        22,
        bytes - 20,
        0xc7b07e7f,
        0xc299290f,
        0xc0de0689,
    ] {
        file.write_all(&field.to_le_bytes()).unwrap();
    }
    file.set_len(bytes.into()).unwrap();
    path
}

#[test]
fn disk_budget_aggregate_across_idle_connections_at_session_admission() {
    let dir = tempfile::tempdir().unwrap();
    let homes = dir.path().join("acp-homes");
    let buckets: Vec<_> = (1..=12)
        .map(|id| {
            let home = homes.join(format!("cvconn_00000000-0000-4000-8000-{id:012}"));
            let bucket = home.join("node-compile-cache").join(BUCKET);
            fs::create_dir_all(&bucket).unwrap();
            fs::write(home.join("offline"), b"keep").unwrap();
            for n in 0..2 {
                sparse_entry(bucket.join(format!("{n:08x}")), 64 * 1024 * 1024);
            }
            bucket
        })
        .collect();
    let foreign = homes.join("unmanaged/node-compile-cache").join(BUCKET);
    fs::create_dir_all(&foreign).unwrap();
    let unknown = sparse_entry(foreign.join("00112233"), 64 * 1024 * 1024);
    let held = buckets[0].join("00000000");
    let reader = File::open(&held).unwrap();
    let stats = || {
        buckets
            .iter()
            .flat_map(|b| fs::read_dir(b).unwrap().flatten())
            .fold((0usize, 0u64), |(n, bytes), file| {
                (n + 1, bytes + file.metadata().unwrap().len())
            })
    };
    let before = stats();
    assert_eq!(before, (24, 1536 * 1024 * 1024));
    open_session(dir.path());
    wait_until(|| stats().0 == 8);
    eprintln!(
        "12 managed connections, each within its own cap: {before:?} -> {:?}",
        stats()
    );
    assert_eq!(stats(), (8, 512 * 1024 * 1024));
    assert!(held.exists() && unknown.exists());
    drop(reader);
    for bucket in &buckets {
        assert_eq!(
            fs::read(bucket.parent().unwrap().parent().unwrap().join("offline")).unwrap(),
            b"keep"
        );
    }
}

#[test]
fn disk_budget_aggregate_counts_files_across_homes_without_double_eviction() {
    let dir = tempfile::tempdir().unwrap();
    let homes = dir.path().join("acp-homes");
    let folders: Vec<_> = (1..=4)
        .map(|id| {
            let home = homes.join(format!("cvconn_00000000-0000-4000-8000-{id:012}"));
            let bucket = home.join("node-compile-cache").join(BUCKET);
            fs::create_dir_all(&bucket).unwrap();
            for n in 0..16 {
                entry(&bucket.join(format!("{n:08x}")), 64);
            }
            bucket
        })
        .collect();
    let count = || {
        folders
            .iter()
            .map(|b| fs::read_dir(b).unwrap().count())
            .sum::<usize>()
    };
    let blocked = claim(folders[0].parent().unwrap()).unwrap();
    trim_connections(&homes, u64::MAX, 10);
    assert_eq!(count(), 16 + 10);
    assert_eq!(fs::read_dir(&folders[0]).unwrap().count(), 16);
    drop(blocked);
    // The snapshots can observe disjoint sets during contention, never more
    // total excess than the complete snapshot. A quiet pass catches up.
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| trim_connections(&homes, u64::MAX, 10));
        }
    });
    assert!(count() >= 10);
    trim_connections(&homes, u64::MAX, 10);
    assert_eq!(count(), 10);
    for pass in 1..=3 {
        for bucket in &folders {
            for n in 0..4 {
                entry(&bucket.join(format!("{:08x}", pass * 100 + n)), 64);
            }
        }
        trim_connections(&homes, u64::MAX, 10);
        assert_eq!(count(), 10);
    }
}
