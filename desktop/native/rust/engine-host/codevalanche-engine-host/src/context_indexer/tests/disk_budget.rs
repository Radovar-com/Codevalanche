use super::super::cache::persist_bounded;
use super::*;
use codevalanche_fs_journal::atomic;
use codevalanche_fs_journal::io_scope::{Observer, Scope};
use std::io;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

#[derive(Default)]
struct Transfers {
    written: AtomicU64,
    stages: AtomicU64,
}

impl Observer for Transfers {
    fn transfer(
        &self,
        _: &str,
        _: &Path,
        _: u64,
        write: bool,
        requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        let n = operation(requested)?;
        if write {
            self.written.fetch_add(n as u64, Ordering::Relaxed);
        }
        Ok(n)
    }
    fn stage(&self, _: &Path, _: &Path) {
        self.stages.fetch_add(1, Ordering::Relaxed);
    }
    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
}

fn observe(f: impl FnOnce()) -> (u64, u64) {
    let transfers = Arc::new(Transfers::default());
    Scope::run(Some(Scope::new(transfers.clone(), "index")), f);
    (
        transfers.stages.load(Ordering::Relaxed),
        transfers.written.load(Ordering::Relaxed),
    )
}

#[test]
fn over_budget_result_never_even_opens_a_stage() {
    let fixture = TestFixture::new("disk-no-write");
    fixture.write("a.txt", &"ab".repeat(65536));
    let state = fixture.state.join(sha256_hex(b"account-a\0workspace-a"));
    let snapshot = index_workspace(fixture.request("initial"), || false, None).unwrap();
    let totals = observe(|| {
        for _ in 0..8 {
            persist_bounded(&state, &snapshot, 32 * 1024).unwrap();
        }
    });
    eprintln!("8 oversized snapshots (stages, bytes): {totals:?}");
    assert_eq!(totals, (0, 0));
}

#[cfg(windows)]
#[test]
fn ordinary_read_handle_prevents_rotation_and_unnecessary_writes() {
    let fixture = TestFixture::new("disk-shared-reader");
    fixture.write("a.txt", &"a".repeat(131072));
    let state = fixture.state.join(sha256_hex(b"account-a\0workspace-a"));
    let run = |id: &str| index_workspace(fixture.request(id), || false, None);
    run("initial").unwrap();
    fixture.write("b.txt", "two");
    run("second").unwrap();
    let previous = state.join("index-v1.previous.json");
    let bytes = fs::read(&previous).unwrap();
    let held = fs::File::open(&previous).unwrap();
    let totals = observe(|| {
        for i in 0..8 {
            fixture.write("b.txt", &"x".repeat(i + 10));
            let _ = run(&format!("read-{i}"));
        }
    });
    eprintln!("8 publications during read (stages, bytes): {totals:?}");
    assert_eq!(totals, (0, 0));
    assert_eq!(fs::read(previous).unwrap(), bytes);
    drop(held);
    assert_eq!(run("retry").unwrap().indexed_file_count, 1);
    assert_eq!(run("restart").unwrap().reused_file_count, 2);
}

#[cfg(windows)]
#[test]
fn disk_budget_locked_publication_leaves_no_large_stages() {
    use std::os::windows::fs::OpenOptionsExt;
    let fixture = TestFixture::new("disk-budget");
    fixture.write("input.txt", &"a".repeat(128 * 1024));
    let state = fixture.state.join(sha256_hex(b"account-a\0workspace-a"));
    let run = |id: &str| index_workspace(fixture.request(id), || false, None);
    run("initial").unwrap();
    fixture.write("b.txt", "two");
    run("second").unwrap();
    fixture.write("b.txt", "three");
    let previous = state.join("index-v1.previous.json");
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&previous)
        .unwrap();
    let bytes = fs::read(&previous).unwrap();
    for i in 0..12 {
        assert_eq!(run(&format!("locked-{i}")).unwrap().files.len(), 2);
    }
    assert_eq!(fs::read(&previous).unwrap(), bytes);
    drop(held);
    for i in 0..4 {
        assert_eq!(
            run(&format!("restart-{i}")).unwrap().reused_file_count,
            if i == 0 { 1 } else { 2 }
        );
    }
    let stages: Vec<_> = fs::read_dir(&state)
        .unwrap()
        .map(Result::unwrap)
        .filter(|e| {
            !matches!(
                e.file_name().to_str(),
                Some("index-v1.json" | "index-v1.previous.json")
            )
        })
        .map(|e| e.metadata().unwrap().len())
        .filter(|n| *n != 0)
        .collect();
    eprintln!(
        "after 12 failed publications and 4 reopens: {} stages, {} bytes",
        stages.len(),
        stages.iter().sum::<u64>()
    );
    assert!(stages.is_empty());
}

#[test]
fn disk_budget_warm_reads_do_not_rotate_or_rewrite_a_valid_snapshot() {
    let fixture = TestFixture::new("disk-reopen");
    fixture.write("a.txt", "unchanged");
    let state = fixture.state.join(sha256_hex(b"account-a\0workspace-a"));
    let run = |id: &str| index_workspace(fixture.request(id), || false, None).unwrap();
    run("initial");
    let original = fs::read(state.join("index-v1.json")).unwrap();
    for i in 0..12 {
        let id = format!("reopen-{i}");
        let result = run(&id);
        assert_eq!(result.request_id, id);
        assert_eq!(result.reused_file_count, 1);
    }
    assert!(!state.join("index-v1.previous.json").exists());
    assert_eq!(fs::read(state.join("index-v1.json")).unwrap(), original);
}

#[test]
fn disk_budget_a_busy_writer_keeps_the_published_generation_intact() {
    let fixture = TestFixture::new("disk-busy");
    fixture.write("a.txt", "original");
    let state = fixture.state.join(sha256_hex(b"account-a\0workspace-a"));
    let run = |id: &str| index_workspace(fixture.request(id), || false, None).unwrap();
    run("initial");
    let original = fs::read(state.join("index-v1.json")).unwrap();
    let held = atomic::open_lock_file(&state.join("index-v1.writer.lock")).unwrap();
    held.try_lock().unwrap();
    fixture.write("a.txt", "modified content");
    std::thread::scope(|scope| {
        for i in 0..8 {
            let run = &run;
            scope.spawn(move || {
                assert_eq!(
                    run(&format!("concurrent-{i}")).files[0].content,
                    "modified content"
                )
            });
        }
    });
    assert_eq!(fs::read(state.join("index-v1.json")).unwrap(), original);
    drop(held);
    assert_eq!(run("retry").indexed_file_count, 1);
    assert_eq!(run("reopen").reused_file_count, 1);
}

#[cfg(windows)]
#[test]
fn disk_budget_rejects_a_junction_above_an_existing_state_folder() {
    let fixture = TestFixture::new("state-junction");
    fixture.write("a.txt", "test");
    let target = fixture.state.with_file_name("outside");
    fs::create_dir_all(target.join("child")).unwrap();
    let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    let status = std::process::Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:P16_LINK -Target $env:P16_TARGET | Out-Null"])
            .env("P16_LINK", &fixture.state)
            .env("P16_TARGET", &target)
            .status().unwrap();
    assert!(status.success());
    let mut request = fixture.request("junction");
    request.state_root.push("child");
    let result = index_workspace(request, || false, None);
    assert_eq!(fs::read_dir(target.join("child")).unwrap().count(), 0);
    assert!(result.is_err());
}

#[test]
fn disk_budget_at_the_byte_limit_or_over_keeps_the_last_good_snapshot() {
    let fixture = TestFixture::new("disk-limit");
    fixture.write("a.txt", "a");
    let state = fixture.state.join(sha256_hex(b"account-a\0workspace-a"));
    let mut snapshot = index_workspace(fixture.request("one"), || false, None).unwrap();
    let initial = fs::read(state.join("index-v1.json")).unwrap();
    snapshot.request_id = "two".into();
    persist_bounded(&state, &snapshot, initial.len() as u64 - 1).unwrap();
    assert_eq!(fs::read(state.join("index-v1.json")).unwrap(), initial);
    assert!(!state.join("index-v1.previous.json").exists());
    persist_bounded(&state, &snapshot, initial.len() as u64).unwrap();
    assert_eq!(
        fs::read(state.join("index-v1.previous.json")).unwrap(),
        initial
    );
    assert_eq!(fs::read_dir(state).unwrap().count(), 3);
}
