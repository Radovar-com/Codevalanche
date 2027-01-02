use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        /// Two tests that start in the same tick of the clock must not share one folder.
        static FIXTURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("cv-p16-{}-{nonce}-{}", std::process::id(), FIXTURES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn put(&self, relative: &str) -> PathBuf {
        let file = self.0.join(relative);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"synthetic").unwrap();
        file
    }
    fn clean(&self, dry: bool) -> Value {
        execute(&json!({"root": self.0, "nowMs": 8_000_000_000_000_i64, "dryRun": dry}))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn disk_budget_only_the_existing_log_rotation_is_eligible_in_mixed_profile_directories() {
    let dir = Fixture::new();
    let protected = [
        "tmp/note.txt",
        "temp/state.sqlite",
        "tmp/assets/file.png",
        "tmp/backup.json",
        "tmp/model.gguf",
        "tmp/offline/cli.exe",
        "tmp/unknown.tmp",
        "fs-journal/scratch/undo.partial",
        "fs-journal/journal/record.tmp",
        "crash-dumps/memory.dmp",
        "Crashpad/reports/last.mdmp",
        "computer-use/snap.png",
        "logs/Crash.log",
        "logs/crash.log.1",
        "logs/backup/main.log.2",
        "logs/main.log",
        "logs/main.log.bak",
        "logs/history.jsonl",
        "logs/profile.db",
        "logs/debug.zip",
        "logs/CRASH-2026.log.2",
        "logs/diagnostics.log.1",
    ];
    for path in protected {
        dir.put(path);
    }
    let old = dir.put("logs/main.log.3");
    let dry = dir.clean(true);
    assert!(old.is_file());
    let run = dir.clean(false);
    let lost = protected
        .iter()
        .filter(|p| !dir.0.join(p).is_file())
        .count();
    eprintln!("{} protected synthetic files, {lost} lost", protected.len());
    assert_eq!(lost, 0);
    assert!(!old.exists());
    assert_eq!(dry["categories"], run["categories"]);
    assert_eq!(run["categories"][0]["removedFiles"], 1);
    assert_eq!(dir.clean(false)["categories"][0]["removedFiles"], 0);
}

#[cfg(windows)]
#[test]
fn disk_budget_cleanup_never_unlinks_a_reader_or_a_second_name() {
    let dir = Fixture::new();
    let file = dir.put("logs/main.log.1");
    let open = fs::File::open(&file).unwrap();
    let other = dir.put("logs/main.log.2");
    fs::hard_link(&other, dir.0.join("other-name")).unwrap();
    let report = dir.clean(false);
    assert!(file.exists() && other.exists());
    assert_eq!(report["categories"][0]["removedFiles"], 0);
    drop(open);
    assert_eq!(dir.clean(false)["categories"][0]["removedFiles"], 1);
    assert!(!file.exists() && other.exists());
}

#[cfg(windows)]
#[test]
fn disk_budget_cleanup_refuses_a_junction_above_the_profile() {
    let dir = Fixture::new();
    let victim = dir.put("outside/profile/logs/main.log.1");
    let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    assert!(std::process::Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:P16_LINK -Target $env:P16_TARGET | Out-Null"])
        .env("P16_LINK", dir.0.join("alias"))
        .env("P16_TARGET", dir.0.join("outside"))
        .status().unwrap().success());
    let result = execute(
        &json!({"root":dir.0.join("alias/profile"),"nowMs":8_000_000_000_000_i64,"dryRun":false}),
    );
    assert!(victim.is_file());
    assert_eq!(result["categories"][0]["removedFiles"], 0);
}

#[test]
fn disk_budget_only_producer_generations_are_counted() {
    let dir = Fixture::new();
    let protected = [
        "logs/a.CURRENT.tmp",
        "logs/currently.tmp",
        "logs/pending",
        "logs/main.log.5",
        "logs/other.log.1",
        "logs/main.log.01",
        "fs-journal/orphan.tmp",
        "fs-journal/blobs/a.tmp",
    ];
    for path in protected {
        dir.put(path);
    }
    for n in 1..=4 {
        dir.put(&format!("logs/main.log.{n}"));
    }
    let missing_mode = execute(&json!({"root": dir.0, "nowMs": 8_000_000_000_000_i64}));
    assert_eq!(missing_mode["dryRun"], true);
    let summary = dir.clean(false);
    assert_eq!(summary["categories"].as_array().unwrap().len(), 5);
    assert_eq!(summary["categories"][0]["removedFiles"], 4);
    for path in protected {
        assert_eq!(fs::read(dir.0.join(path)).unwrap(), b"synthetic");
    }
}

#[cfg(windows)]
#[test]
fn disk_budget_keeps_replacements_and_pins_the_ancestor_chain() {
    let dir = Fixture::new();
    let path = dir.put("profile/logs/main.log.1");
    let parent = path.parent().unwrap();
    let guard = pin(parent).unwrap();
    let mut files = inventory(parent);
    assert_eq!(files.len(), 1);
    let before = files.pop().unwrap();
    let mtime = fs::metadata(&path).unwrap().modified().unwrap();
    assert!(fs::rename(dir.0.join("profile"), dir.0.join("elsewhere")).is_err());
    fs::rename(&path, dir.0.join("saved")).unwrap();
    fs::write(&path, b"preserved").unwrap();
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    assert!(remove(&before).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"preserved");
    drop(guard);
    fs::rename(dir.0.join("profile"), dir.0.join("elsewhere")).unwrap();
}

// Synthetic bytes only. No shell, browser or real profile.
const DUMP: &str = "e5ae6712-5486-49ef-be01-b429b83b86fe.dmp";
const SHOT: &str = "computer-use/captures/windows-shot-1770000000000.png";
const TEMP: &str = "tmp/.creator-tmp-2147483646-17";

fn dump(root: &Fixture, dir: &str) -> PathBuf {
    let path = root.put(&format!("{dir}/{DUMP}"));
    let mut bytes = [0u8; 48];
    bytes[..6].copy_from_slice(b"MDMP\x93\xa7");
    bytes[8] = 1;
    bytes[12] = 32;
    bytes[32] = 7;
    bytes[36] = 4;
    bytes[40] = 44;
    fs::write(&path, bytes).unwrap();
    path
}

fn shot(root: &Fixture) -> PathBuf {
    let path = root.put(SHOT);
    let png: &[u8]=b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\rIDAT\x08\xd7\x63\xf8\xcf\xc0\xf0\x1f\0\x05\0\x01\xff\x72\x9c\x52\x67\0\0\0\0IEND\xaeB\x60\x82";
    fs::write(&path, png).unwrap();
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(UNIX_EPOCH + std::time::Duration::from_millis(1770000000000))
        .unwrap();
    path
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn r2_old_producer_artifacts_reclaimed_once_with_an_exact_preview() {
    let dir = Fixture::new();
    let files = [
        shot(&dir),
        dump(&dir, "webview2/main-studio/EBWebView/Crashpad/reports"),
        dump(&dir, "Crashpad/completed"),
        dump(&dir, "crash-dumps"),
        dir.put(TEMP),
        dir.put("temp/.creator-contained-fs-partial-2147483646-7"),
    ];
    let expected: u64 = files.iter().map(|p| fs::metadata(p).unwrap().len()).sum();
    let before = dir.clean(true);
    assert!(files.iter().all(|p| p.exists()));
    let report = dir.clean(false);
    assert_eq!(before["categories"], report["categories"]);
    let rows = report["categories"].as_array().unwrap();
    let removed: Vec<_> = rows
        .iter()
        .map(|row| row["removedFiles"].as_u64().unwrap())
        .collect();
    let bytes: u64 = rows
        .iter()
        .map(|row| row["removedBytes"].as_u64().unwrap())
        .sum();
    eprintln!("synthetic rows {removed:?}, {bytes} of {expected} B reclaimed");
    assert_eq!(removed, vec![0, 1, 0, 3, 2]);
    assert_eq!(bytes, expected);
    assert!(files.iter().all(|p| !p.exists()));
    assert!(dir.clean(false)["categories"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["removedFiles"] == 0));
}

#[test]
fn r2_preserves_human_files_pending_and_live_owners_even_when_old() {
    let dir = Fixture::new();
    let photo = shot(&dir);
    let locked = dir.put("computer-use/computer-use.lock");
    let copy = dir.put("computer-use/captures/holiday.png");
    fs::copy(&photo, &copy).unwrap();
    let notes = dir.put("computer-use/captures/windows-shot-1770000000001.png");
    let human = dump(&dir, "Crashpad/pending");
    let arbitrary = dir.put("crash-dumps/human.dmp");
    fs::copy(&human, &arbitrary).unwrap();
    let renamed = dir.put(&format!("crash-dumps/{DUMP}"));
    let current = dir.put(&format!("tmp/.creator-tmp-{}-99", std::process::id()));
    let protected = [
        locked,
        copy,
        notes,
        human,
        arbitrary,
        renamed,
        current,
        dir.put("tmp/.creator-tmp-2147483646-7.txt"),
        dir.put("temp/.creator-tmp-0-0"),
        dir.put("tmp/.creator-tmp-2147483646-1.tmp"),
        dir.put("tmp/sub/.creator-tmp-2147483646-2"),
        dir.put("logs/crash-box/main.json"),
    ];
    let report = dir.clean(false);
    assert!(protected.iter().all(|p| p.exists()));
    assert!(photo.is_file());
    assert!(report["categories"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["removedFiles"] == 0));
    fs::remove_file(&protected[0]).unwrap();
    assert_eq!(dir.clean(false)["categories"][1]["removedFiles"], 1);
    assert!(protected.iter().skip(1).all(|p| p.exists()));
}

#[test]
fn r2_pending_dump_sidecars_and_database_bytes_survive() {
    let dir = Fixture::new();
    let file = dump(&dir, "Crashpad/reports");
    let other = dump(&dir, "crash-dumps");
    let marker = dir.put(&format!("Crashpad/reports/{DUMP}.pending"));
    let lock = dir.put(&format!("crash-dumps/{DUMP}.lock"));
    let db = dir.put(TEMP);
    fs::write(&db, b"SQLite format 3\0synthetic").unwrap();
    let report = dir.clean(false);
    assert_eq!(report["categories"][3]["removedFiles"], 0);
    for path in [&file, &other, &marker, &lock, &db] {
        assert!(path.exists());
    }
    fs::remove_file(marker).unwrap();
    fs::remove_file(lock).unwrap();
    assert_eq!(dir.clean(false)["categories"][3]["removedFiles"], 2);
    assert!(db.exists());
}

#[cfg(windows)]
#[test]
fn r2_concurrent_runs_preserve_readers_links_and_replacements() {
    let dir = Fixture::new();
    let files = [shot(&dir), dump(&dir, "crash-dumps"), dir.put(TEMP)];
    let readers = files.each_ref().map(|path| fs::File::open(path).unwrap());
    let link = dump(&dir, "Crashpad/reports");
    fs::hard_link(&link, dir.0.join("other-name")).unwrap();
    let sweep = || {
        std::thread::scope(|s| {
            let runs: Vec<_> = (0..4).map(|_| s.spawn(|| dir.clean(false))).collect();
            runs.into_iter()
                .map(|r| {
                    r.join().unwrap()["categories"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|row| row["removedFiles"].as_u64().unwrap())
                        .sum::<u64>()
                })
                .sum::<u64>()
        })
    };
    assert_eq!(sweep(), 0);
    assert!(files.iter().all(|p| p.exists()));
    drop(readers);
    assert_eq!(sweep(), 3);
    assert!(link.exists());
    assert_eq!(sweep(), 0);
    let path = dir.put(TEMP);
    let _guard = pin(path.parent().unwrap()).unwrap();
    let before = inspect(path.clone(), Kind::Stage(2147483646)).unwrap();
    fs::rename(&path, dir.0.join("previous")).unwrap();
    fs::write(&path, b"important").unwrap();
    assert!(remove(&before).is_err());
    assert_eq!(fs::read(path).unwrap(), b"important");
}

#[cfg(windows)]
#[test]
fn r2_junctions_in_the_three_retention_paths_never_lead_outside() {
    let dir = Fixture::new();
    let outside = Fixture::new();
    let targets = [
        shot(&outside),
        dump(&outside, "Crashpad/reports"),
        outside.put(TEMP),
    ];
    let ps = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    use std::os::windows::process::CommandExt;
    assert!(std::process::Command::new(ps).creation_flags(0x08000000)
        .args(["-NoProfile", "-NonInteractive","-Command",
        "$ErrorActionPreference='Stop'; foreach($name in 'computer-use','Crashpad','tmp'){New-Item -ItemType Junction -Path (Join-Path $env:P16_LINK $name) -Target (Join-Path $env:P16_TARGET $name) | Out-Null}"])
        .env("P16_LINK",&dir.0).env("P16_TARGET",&outside.0).status().unwrap().success());
    let report = dir.clean(false);
    assert!(report["categories"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["files"] == 0));
    assert!(targets.iter().all(|p| p.exists()));
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn r2_real_atomic_stage_waits_for_the_publishing_process_to_exit() {
    use codevalanche_fs_journal::{
        atomic::{AtomicWrite, AtomicWriteOptions},
        FsLimits,
    };
    const CHILD: &str = "CODEVALANCHE_P16_STAGE_CHILD";
    if std::env::var(CHILD).ok().as_deref() == Some("synthetic-writer") {
        let profile = std::env::current_dir().unwrap();
        assert_eq!(profile.parent(), Some(std::env::temp_dir().as_path()));
        assert!(profile
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("cv-p16-"));
        let target = profile.join("tmp/output");
        let mut stage =
            AtomicWrite::begin(&target, &AtomicWriteOptions::durable(), &FsLimits::DEFAULT)
                .unwrap();
        stage.write_all(&[1; 8192]).unwrap();
        stage.prepare().unwrap();
        let report = execute(&json!({"root":profile,"nowMs":8_000_000_000_000_i64,"dryRun":false}));
        assert_eq!(report["categories"][4]["removedFiles"], 0);
        assert!(stage.temp_path().is_file());
        // Emulate process loss after flush, before publication, without
        // terminating the test runner or signalling another process.
        std::mem::forget(stage);
        return;
    }
    let dir = Fixture::new();
    fs::create_dir(dir.0.join("tmp")).unwrap();
    for _ in 0..3 {
        let mut writer = std::process::Command::new(std::env::current_exe().unwrap());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            writer.creation_flags(0x08000000);
        }
        let status = writer
            .current_dir(&dir.0)
            .env(CHILD, "synthetic-writer")
            .args([
                "r2_real_atomic_stage_waits_for_the_publishing_process_to_exit",
                "--test-threads=1",
                "--quiet",
            ])
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(dir.clean(true)["categories"][4]["removedBytes"], 8192);
        assert_eq!(dir.clean(false)["categories"][4]["removedBytes"], 8192);
        assert_eq!(dir.clean(false)["categories"][4]["files"], 0);
    }
}

#[cfg(unix)]
#[test]
fn r2_lease_without_diagnostic_metadata_still_protects_active_capture() {
    let dir = Fixture::new();
    let file = shot(&dir);
    let lease = dir.put("computer-use/computer-use.lease");
    let held = fs::File::options()
        .read(true)
        .write(true)
        .open(&lease)
        .unwrap();
    held.try_lock().unwrap();
    assert_eq!(dir.clean(false)["categories"][1]["removedFiles"], 0);
    assert!(file.is_file());
    drop(held);
    assert_eq!(dir.clean(false)["categories"][1]["removedFiles"], 1);
    assert!(lease.is_file());
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn r2_age_limits_do_not_expire_a_file_at_the_boundary() {
    let dir = Fixture::new();
    let files = [shot(&dir), dump(&dir, "crash-dumps"), dir.put(TEMP)];
    let base = 1770000000000u64;
    for file in &files {
        fs::File::options()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_millis(base))
            .unwrap();
    }
    for (days, row) in [(7, 4), (14, 1), (30, 3)] {
        let when = base + days * 86_400_000u64;
        let clean = |time: u64| execute(&json!({"root":dir.0,"nowMs":time,"dryRun":false}));
        assert_eq!(clean(when)["categories"][row]["removedFiles"], 0);
        assert_eq!(clean(when + 1)["categories"][row]["removedFiles"], 1);
    }
    assert!(files.iter().all(|p| !p.exists()));
}

#[test]
fn r2_bounded_scan_charges_foreign_files_without_descending() {
    let dir = Fixture::new();
    for n in 0..10 {
        dir.put(&format!("tmp/notes-{n}"));
    }
    let mut budget = 3;
    let mut truncated = false;
    let mut files = Vec::new();
    let tmp = dir.0.join("tmp");
    let _guard = pin(&tmp).unwrap();
    owned::collect(
        &tmp,
        "temp",
        &Instant::now(),
        &mut budget,
        &mut truncated,
        &mut files,
    );
    assert_eq!(budget, 0);
    assert!(truncated && files.is_empty());
    assert_eq!(fs::read_dir(tmp).unwrap().count(), 10);
}

#[test]
fn r2_active_artifacts_are_rejected_before_reading_payloads() {
    use std::io::Seek;
    let dir = Fixture::new();
    let photo = shot(&dir);
    dir.put("computer-use/computer-use.lock");
    let report = dump(&dir, "crash-dumps");
    dir.put(&format!("crash-dumps/{DUMP}.pending"));
    let pid = std::process::id();
    let stage = dir.put(&format!("tmp/.creator-tmp-{pid}-0"));
    fs::write(&stage, [9; 128]).unwrap();
    let candidates = [
        (photo, Kind::Capture(Some(1770000000000))),
        (report, Kind::Dump),
        (stage, Kind::Stage(pid)),
    ];
    let offsets = candidates.map(|(path, kind)| {
        let candidate = inspect(path.clone(), kind).unwrap();
        let mut f = fs::File::open(path).unwrap();
        assert!(!candidate.verified(&f));
        f.stream_position().unwrap()
    });
    assert_eq!(offsets, [0, 0, 0]);
}
