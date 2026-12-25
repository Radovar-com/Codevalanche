//! Safe Reset and the agents' journal, written and opened by its real writer.
//! The signed anchor lies beside the journal's folder: after a reset the next
//! start must find both or neither. Made-up profiles only.
use codevalanche_agent_durable_writer::{FileLock, Journal};
use codevalanche_safe_reset::{
    apply_reset, preview_reset, ResetReport, ResetRequest, SAFE_RESET_PROTECTION_FILE,
};
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime},
};

const NOW: &str = "2026-12-23T10:00:00.000Z";
const MISSING_JOURNAL: &str = "journal_incomplete_initialization";

struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let base = std::env::var_os("FN3_TEST_ROOT").map_or_else(std::env::temp_dir, PathBuf::from);
        let nonce = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = base.join(format!(
            "codevalanche-reset-journal-{}-{nonce}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(root.join(".creator-workspaces")).unwrap();
        Self(root)
    }
    fn journal(&self) -> PathBuf {
        self.0.join("agent-events-v2")
    }
    fn append_lock(&self) -> PathBuf {
        self.journal().join("events.append.lock")
    }
    fn leftover(&self) -> PathBuf {
        self.0.join(".agent-events-v2.removing")
    }
    fn anchors(&self) -> PathBuf {
        self.0.join(".creator-agent-log-anchors")
    }
    fn request(&self) -> ResetRequest {
        ResetRequest {
            state_root: self.0.clone(),
            workspace_storage_root: self.0.join(".creator-workspaces"),
            selected_project_paths: vec![],
            allowed_external_roots: vec![],
            legacy_settings_path: None,
            legacy_settings_allowed_root: None,
        }
    }
    fn reset(&self) -> ResetReport {
        let request = self.request();
        let plan = preview_reset(&request).unwrap();
        apply_reset(&request, &plan.plan_id).unwrap()
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn open(root: &Path) -> Result<Journal, String> {
    Journal::open(root, NOW, "test-owner")
}
fn refusal(root: &Path) -> String {
    open(root).err().expect("the journal opened")
}
fn start_run(journal: &mut Journal, run: &str) -> Result<serde_json::Value, String> {
    let event = json!({"v":1,"runId":run,"seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"task":"test"}});
    journal.append(&event, NOW)
}
/// A closed journal holding one run; answers where its anchor lies.
fn written(root: &Path) -> PathBuf {
    start_run(&mut open(root).unwrap(), "run_old").unwrap();
    let anchor = Journal::anchor_for_root(root).unwrap();
    assert!(anchor.is_file());
    anchor
}
/// The old run is still in the journal: its first event is refused again.
fn assert_kept(root: &Path) {
    let mut journal = open(root).unwrap();
    assert!(start_run(&mut journal, "run_old").is_err());
    start_run(&mut journal, "run_next").unwrap();
}
fn assert_fresh(root: &Path) {
    start_run(&mut open(root).unwrap(), "run_old").unwrap();
    // And the start after that one.
    assert_kept(root);
}

#[test]
fn agents_start_again_after_a_reset() {
    let profile = Profile::new();
    written(&profile.journal());
    let report = profile.reset();
    assert!(report.completed);
    assert!(!profile.journal().exists());
    assert_fresh(&profile.journal());
}

#[test]
fn a_journal_that_disappeared_without_a_reset_is_still_refused() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    fs::remove_dir_all(profile.journal()).unwrap();
    // The refused start leaves an empty folder; the next one is refused too.
    for _ in 0..2 {
        assert_eq!(refusal(&profile.journal()), MISSING_JOURNAL);
    }
    assert!(anchor.is_file());
}

#[test]
fn a_reset_never_touches_the_anchor_of_another_journal() {
    let profile = Profile::new();
    let other = profile.0.join("another-journal");
    let (anchor, others) = (written(&profile.journal()), written(&other));
    assert_eq!(anchor.parent(), others.parent());
    let before = fs::read(&others).unwrap();
    assert!(profile.reset().completed);
    assert_eq!(fs::read(&others).unwrap(), before);
    assert_kept(&other);
}

#[test]
fn a_journal_folder_without_an_anchor_is_reset() {
    let profile = Profile::new();
    fs::create_dir_all(profile.journal()).unwrap();
    fs::write(profile.journal().join("events.jsonl"), "").unwrap();
    assert!(profile.reset().completed);
    assert_fresh(&profile.journal());
}

/// A folder link anyone may make: a junction on Windows.
#[cfg(windows)]
fn link_folder(link: &Path, target: &Path) {
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .unwrap();
    assert!(made.status.success());
}
#[cfg(not(windows))]
fn link_folder(link: &Path, target: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}
/// Removes the link, never what lies behind it.
fn unlink_folder(link: &Path) {
    #[cfg(windows)]
    fs::remove_dir(link).unwrap();
    #[cfg(not(windows))]
    fs::remove_file(link).unwrap();
}
fn reason(report: &ResetReport, name: &str) -> String {
    let refused = report
        .refused
        .iter()
        .find(|entry| entry.path.ends_with(name));
    refused.expect("nothing refused").reason.clone()
}

/// A reset that died while deleting: the journal's folder is gone, the moved
/// one still holds conversations. The next reset lists it and removes it.
#[test]
fn a_moved_journal_left_behind_is_listed_and_removed() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    fs::rename(&anchor, profile.journal().join("reset-anchor.head.json")).unwrap();
    fs::rename(profile.journal(), profile.leftover()).unwrap();
    let plan = preview_reset(&profile.request()).unwrap();
    assert!(plan
        .targets
        .iter()
        .any(|target| target.path.ends_with(".agent-events-v2.removing")));
    assert!(profile.reset().completed);
    assert!(!profile.leftover().exists());
    assert_fresh(&profile.journal());
}

/// Both at once: agents worked again after that reset.
#[test]
fn a_moved_journal_left_behind_goes_together_with_the_new_one() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    fs::create_dir_all(profile.leftover().join("half-deleted")).unwrap();
    assert!(profile.reset().completed);
    assert!(!profile.leftover().exists() && !anchor.exists());
    assert_fresh(&profile.journal());
}

/// Something that may not be deleted lies where the journal would move: the
/// anchor comes back, and what is behind the link stays.
#[test]
fn a_journal_that_cannot_move_away_stays_whole() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    let elsewhere = Profile::new();
    fs::write(elsewhere.0.join("kept.txt"), "kept").unwrap();
    link_folder(&profile.leftover(), &elsewhere.0);
    let report = profile.reset();
    assert!(!report.completed);
    assert!(reason(&report, "agent-events-v2").starts_with("delete_failed:"));
    assert!(anchor.is_file());
    assert_kept(&profile.journal());

    unlink_folder(&profile.leftover());
    assert!(elsewhere.0.join("kept.txt").is_file());
    assert!(profile.reset().completed);
    assert_fresh(&profile.journal());
}

#[test]
fn an_anchor_that_cannot_move_leaves_the_journal_whole() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    // A file cannot take the place of a folder that is not empty.
    let in_the_way = profile.journal().join("reset-anchor.head.json");
    fs::create_dir_all(in_the_way.join("something")).unwrap();
    assert!(!profile.reset().completed);
    assert!(anchor.is_file());
    assert_kept(&profile.journal());

    fs::remove_dir_all(&in_the_way).unwrap();
    assert!(profile.reset().completed);
    assert_fresh(&profile.journal());
}

#[test]
fn an_anchor_reached_through_a_link_is_refused_with_the_journal_whole() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    let elsewhere = Profile::new();
    let moved = elsewhere.0.join("anchors");
    fs::rename(profile.anchors(), &moved).unwrap();
    link_folder(&profile.anchors(), &moved);
    let report = profile.reset();
    unlink_folder(&profile.anchors());
    fs::rename(&moved, profile.anchors()).unwrap();
    assert!(!report.completed);
    assert_eq!(
        reason(&report, "agent-events-v2"),
        "symlink_or_reparse_target"
    );
    assert!(anchor.is_file());
    assert_kept(&profile.journal());
}

/// A program that lets nobody delete or move the file it has open.
#[cfg(windows)]
#[test]
fn a_file_held_without_delete_sharing_leaves_the_journal_whole() {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_READ_AND_WRITE: u32 = 0x1 | 0x2;
    for hold_the_anchor in [false, true] {
        let profile = Profile::new();
        let anchor = written(&profile.journal());
        let events = profile.journal().join("events.jsonl");
        let held = fs::File::options()
            .read(true)
            .share_mode(SHARE_READ_AND_WRITE)
            .open(if hold_the_anchor { &anchor } else { &events })
            .unwrap();
        let report = profile.reset();
        drop(held);
        assert!(!report.completed);
        assert!(anchor.is_file(), "the anchor did not come back");
        assert_kept(&profile.journal());
        assert!(profile.reset().completed);
        assert_fresh(&profile.journal());
    }
}

/// Windows refuses to move a folder holding an open file, other systems do not.
/// Either way the next start works: with the whole journal or with a new one.
#[test]
fn a_reset_while_a_journal_file_is_open_leaves_a_working_start() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    let held = fs::File::open(profile.journal().join("events.jsonl")).unwrap();
    let report = profile.reset();
    drop(held);
    assert_eq!(report.completed, !anchor.exists());
    if report.completed {
        assert_fresh(&profile.journal());
    } else {
        assert_kept(&profile.journal());
        assert!(profile.reset().completed);
        assert_fresh(&profile.journal());
    }
}

/// What a reset leaves when its process dies between the two moves, and what
/// one did before the anchor went with its journal. Both are refused at the
/// next start, and the next reset ends both.
#[test]
fn the_next_reset_ends_either_half_of_a_journal() {
    let without_anchor = Profile::new();
    let anchor = written(&without_anchor.journal());
    let carried = without_anchor.journal().join("reset-anchor.head.json");
    fs::rename(&anchor, &carried).unwrap();
    refusal(&without_anchor.journal());
    assert!(!anchor.exists(), "a missing anchor is never signed again");

    let without_journal = Profile::new();
    written(&without_journal.journal());
    fs::remove_dir_all(without_journal.journal()).unwrap();
    assert_eq!(refusal(&without_journal.journal()), MISSING_JOURNAL);

    for profile in [without_anchor, without_journal] {
        assert!(profile.reset().completed);
        assert_fresh(&profile.journal());
    }
}

/// The app keeps its journal open while the reset runs in another process.
#[test]
fn a_running_app_never_brings_the_reset_journal_back() {
    let profile = Profile::new();
    let mut running = open(&profile.journal()).unwrap();
    start_run(&mut running, "run_old").unwrap();
    let anchor = Journal::anchor_for_root(&profile.journal()).unwrap();
    assert!(profile.reset().completed);
    assert!(start_run(&mut running, "run_late").is_err());
    assert!(!anchor.exists());
    drop(running);
    assert_fresh(&profile.journal());
}

/// Every file under a folder with its bytes, sorted by path.
fn files(folder: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files(&path));
        } else {
            let bytes = fs::read(&path).unwrap();
            found.push((path, bytes));
        }
    }
    found.sort();
    found
}

/// An app that is writing keeps its journal; the reset says it did not finish.
#[test]
fn a_held_journal_is_refused_whole_and_reset_once_released() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    let before = (files(&profile.journal()), fs::read(&anchor).unwrap());
    let held = FileLock::take_for_append(profile.append_lock()).unwrap();
    let report = profile.reset();
    drop(held);
    assert!(!report.completed);
    let refused = reason(&report, "agent-events-v2");
    assert_eq!(refused, "delete_failed:journal_in_use");
    let after = (files(&profile.journal()), fs::read(&anchor).unwrap());
    assert!(before == after, "the refused reset changed the journal");

    assert!(profile.reset().completed);
    assert!(!anchor.exists());
    assert_fresh(&profile.journal());
}

/// A crashed app leaves its lock behind: its process is gone, or its number
/// already belongs to another one.
#[test]
fn a_lock_left_by_a_dead_process_never_stops_a_reset() {
    let another_birth = "0".repeat(64);
    for (pid, generation) in [
        (99_999_999, String::new()),
        (std::process::id(), another_birth),
    ] {
        let profile = Profile::new();
        written(&profile.journal());
        let token = format!("{pid}:1766484000000:left-behind:{generation}\n");
        fs::write(profile.append_lock(), token).unwrap();
        assert!(profile.reset().completed, "stopped by a lock of {pid}");
        assert_fresh(&profile.journal());
    }
}

/// Nobody can tell whose lock this is: it counts as held while it is recent.
#[test]
fn a_lock_without_a_known_owner_stops_a_reset_only_while_recent() {
    let profile = Profile::new();
    let anchor = written(&profile.journal());
    fs::write(profile.append_lock(), "not a token\n").unwrap();
    assert!(!profile.reset().completed);
    assert!(anchor.is_file() && profile.journal().join("events.jsonl").is_file());

    let lock = fs::File::options()
        .write(true)
        .open(profile.append_lock())
        .unwrap();
    lock.set_modified(SystemTime::now() - Duration::from_secs(2 * 60 * 60))
        .unwrap();
    drop(lock);
    assert!(profile.reset().completed);
    assert!(!anchor.exists());
    assert_fresh(&profile.journal());
}

/// A journal too damaged to open is what a reset is for.
#[test]
fn a_damaged_or_emptied_journal_is_reset() {
    for emptied in [false, true] {
        let profile = Profile::new();
        let anchor = written(&profile.journal());
        if emptied {
            fs::remove_dir_all(profile.journal()).unwrap();
            fs::create_dir(profile.journal()).unwrap();
        } else {
            fs::remove_file(profile.journal().join("manifest.json")).unwrap();
        }
        refusal(&profile.journal());
        assert!(profile.reset().completed);
        assert!(!anchor.exists());
        assert_fresh(&profile.journal());
    }
}

/// A reset in 1.1.90: it wrote its record, then deleted the journal's folder
/// and left the anchor. Answers where that anchor lies.
fn reset_by_an_older_version(profile: &Profile) -> PathBuf {
    let anchor = written(&profile.journal());
    fs::write(
        profile.0.join(SAFE_RESET_PROTECTION_FILE),
        r#"{"schemaVersion":1,"protectedTargetIds":[]}"#,
    )
    .unwrap();
    fs::remove_dir_all(profile.journal()).unwrap();
    anchor
}

/// 23 Dec 2026: after a reset in 1.1.90 no agent started, also
/// after the update, until a second reset. The start now ends that by itself.
#[test]
fn a_start_after_an_older_reset_works_without_a_second_reset() {
    for refused_since in [false, true] {
        let profile = Profile::new();
        let anchor = reset_by_an_older_version(&profile);
        let other = written(&profile.0.join("another-journal"));
        let (left, others) = (fs::read(&anchor).unwrap(), fs::read(&other).unwrap());
        if refused_since {
            // What the refused starts of the older version left.
            fs::create_dir_all(profile.journal().join("worker-leases")).unwrap();
        }
        assert_fresh(&profile.journal());
        let aside = anchor.with_extension("before-reset.json");
        assert_eq!(
            fs::read(aside).unwrap(),
            left,
            "the old anchor is kept aside"
        );
        assert_eq!(fs::read(&other).unwrap(), others);
        assert_kept(&profile.0.join("another-journal"));
    }
}

/// Only that leftover: a history that went missing later, or of which anything
/// is left, is still refused, however many resets there were before.
#[test]
fn a_journal_lost_after_a_reset_or_only_in_part_is_still_refused() {
    let lost_later = Profile::new();
    written(&lost_later.journal());
    assert!(lost_later.reset().completed);
    // The journal below was written well after that reset.
    fs::OpenOptions::new()
        .write(true)
        .open(lost_later.0.join(SAFE_RESET_PROTECTION_FILE))
        .and_then(|record| {
            record.set_modified(std::time::SystemTime::now() - Duration::from_secs(60))
        })
        .unwrap();
    let anchor = written(&lost_later.journal());
    fs::remove_dir_all(lost_later.journal()).unwrap();

    let in_part = Profile::new();
    let part_anchor = reset_by_an_older_version(&in_part);
    fs::create_dir_all(in_part.journal().join("archive")).unwrap();

    for (profile, anchor) in [(lost_later, anchor), (in_part, part_anchor)] {
        for _ in 0..2 {
            assert_eq!(refusal(&profile.journal()), MISSING_JOURNAL);
        }
        assert!(anchor.is_file());
    }
}

/// The way out by hand for a profile an older reset left with only the anchor:
/// that one file moves out, and nothing else in the profile changes.
#[test]
fn moving_the_leftover_anchor_out_lets_agents_start_again() {
    for emptied in [false, true] {
        let profile = Profile::new();
        let anchor = written(&profile.journal());
        written(&profile.0.join("another-journal"));
        fs::write(profile.0.join("settings.json"), "{\"theme\":\"dark\"}").unwrap();
        fs::remove_dir_all(profile.journal()).unwrap();
        if emptied {
            fs::create_dir(profile.journal()).unwrap();
        }
        let mut expected = files(&profile.0);
        expected.retain(|(path, _)| *path != anchor);
        assert_eq!(refusal(&profile.journal()), MISSING_JOURNAL);

        let kept = Profile::new();
        fs::rename(&anchor, kept.0.join("anchor-moved-out.json")).unwrap();
        assert!(files(&profile.0) == expected);
        assert_fresh(&profile.journal());
        let new_anchor = Journal::anchor_for_root(&profile.journal()).unwrap();
        let mut others = files(&profile.0);
        others.retain(|(path, _)| *path != new_anchor && !path.starts_with(profile.journal()));
        assert!(others == expected, "the recovery touched another file");
    }
}

fn closing_profile(name: &str) -> Profile {
    let base = std::env::var_os("FN3_TEST_ROOT").map_or_else(std::env::temp_dir, PathBuf::from);
    let nonce = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = base.join(format!("reset-{name}-{}-{nonce}", std::process::id()));
    fs::create_dir(&root).expect("exclusive test profile");
    fs::write(root.join(".synthetic-reset-profile"), b"reset fixture").unwrap();
    let profile = Profile(root);
    let storage = profile.0.join(".creator-workspaces/local");
    fs::create_dir_all(&storage).unwrap();
    fs::write(storage.join("studio-ui-state.json"), "{}").unwrap();
    fs::create_dir(profile.0.join("agent-turns")).unwrap();
    fs::write(profile.0.join("agent-turns/old.txt"), "old").unwrap();
    fs::write(profile.0.join("settings.json"), "{}").unwrap();
    fs::write(profile.0.join("browser-history.json"), "[]").unwrap();
    fs::write(profile.0.join("unrelated.txt"), "keep").unwrap();
    fs::create_dir(profile.0.join("untouched")).unwrap();
    fs::write(profile.0.join("untouched/other.bin"), [0, 255, 17]).unwrap();
    written(&profile.journal());
    profile
}

fn assert_other_data(profile: &Profile) {
    assert_eq!(fs::read(profile.0.join(".synthetic-reset-profile")).unwrap(), b"reset fixture");
    let other = profile.0.join("untouched");
    assert_eq!(files(&other), vec![(other.join("other.bin"), vec![0, 255, 17])]);
    assert_eq!(fs::read(profile.0.join("unrelated.txt")).unwrap(), b"keep");
}

#[test]
fn closing_writes_do_not_cancel_the_confirmed_reset() {
    check_closing_write(false);
}

#[test]
fn closing_writes_include_a_late_event_file() {
    check_closing_write(true);
}

fn check_closing_write(late_file: bool) {
    use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
    use codevalanche_safe_reset::{delete_taken_away, finish_at_start, window_reset_id};

    let profile = closing_profile(if late_file { "file" } else { "lease" });
    let journal = profile.journal();
    let leases = WorkerLeases::current(&journal).unwrap();
    let lease = leases.claim("run_old", "owner", "runtime", NOW).unwrap();
    let report = profile.reset();
    assert!(report.completed && report.refused.is_empty(), "{report:?}");
    assert!(!journal.exists() && profile.0.join("agent-turns/old.txt").exists());
    assert_eq!(window_reset_id(&profile.0), None);

    assert_eq!(leases.release(&lease).unwrap(), "missing");
    if late_file {
        fs::create_dir_all(&journal).unwrap();
        fs::write(journal.join("events.jsonl"), "{}\n").unwrap();
    }
    let settings = profile.0.join("settings.json");
    fs::write(&settings, r#"{"theme":"old"}"#).unwrap();

    let result = finish_at_start(&profile.0);
    assert_other_data(&profile);
    for name in [
        "agent-events-v2",
        "agent-turns",
        "settings.json",
        "browser-history.json",
        ".creator-workspaces/local/studio-ui-state.json",
    ] {
        assert!(!profile.0.join(name).exists(), "{name} survived: {result:?}");
    }
    assert_eq!(result.unwrap().kept, 0);
    let id = window_reset_id(&profile.0).unwrap();
    delete_taken_away(&profile.0).unwrap();
    assert_eq!(fs::read(profile.0.join("unrelated.txt")).unwrap(), b"keep");
    fs::write(&settings, "new").unwrap();
    assert_eq!(finish_at_start(&profile.0), None);
    assert_eq!(window_reset_id(&profile.0), Some(id));
    assert_eq!(fs::read(&settings).unwrap(), b"new");
    assert_other_data(&profile);
    assert_fresh(&journal);
}

#[test]
fn closing_recovery_leaves_a_new_signed_journal_alone() {
    use codevalanche_safe_reset::{finish_at_start, window_reset_id};

    let profile = closing_profile("new-journal");
    assert!(profile.reset().completed);
    written(&profile.journal());
    assert_eq!(finish_at_start(&profile.0), None);
    assert_eq!(window_reset_id(&profile.0), None);
    assert!(profile.0.join("agent-turns/old.txt").exists());
    assert_other_data(&profile);
    assert_kept(&profile.journal());
}

#[test]
fn closing_recovery_requires_the_original_record_and_only_closing_writes() {
    use codevalanche_safe_reset::{finish_at_start, window_reset_id};

    for changed in [false, true] {
        let profile = closing_profile(if changed { "record" } else { "unknown" });
        assert!(profile.reset().completed);
        fs::create_dir(profile.journal()).unwrap();
        let late = profile.journal().join("events.jsonl");
        fs::write(&late, "{}\n").unwrap();
        if changed {
            // Still valid JSON with exactly the same targets, but a different record.
            let record = profile.0.join(".safe-reset-pending.json");
            let mut bytes = fs::read(&record).unwrap();
            bytes.push(b' ');
            fs::write(&record, bytes).unwrap();
        } else {
            fs::write(profile.journal().join("unrelated.txt"), "keep").unwrap();
        }
        assert_eq!(finish_at_start(&profile.0), None);
        assert_eq!(window_reset_id(&profile.0), None);
        assert!(profile.0.join("agent-turns/old.txt").exists());
        assert!(late.exists());
        assert_eq!(fs::read(&late).unwrap(), b"{}\n");
        assert_other_data(&profile);
        if !changed {
            assert_eq!(fs::read(profile.journal().join("unrelated.txt")).unwrap(), b"keep");
        }
    }
}

#[test]
fn closing_move_is_bound_to_the_exact_record_and_consumed_once() {
    use codevalanche_safe_reset::{finish_at_start, window_reset_id};
    use sha2::{Digest, Sha256};

    let profile = closing_profile("witness");
    let report = profile.reset();
    assert!(report.completed && report.refused.is_empty());
    let record = profile.0.join(".safe-reset-pending.json");
    let proof = profile.0.join(".safe-reset-journal-moved");
    let hash = Sha256::digest(fs::read(&record).unwrap());
    assert_eq!(
        fs::read_to_string(&proof).expect("the move must have a durable witness"),
        format!("codevalanche-reset-moved-v1:{hash:x}")
    );
    fs::create_dir(profile.journal()).unwrap();
    let result = finish_at_start(&profile.0).expect("confirmed reset must finish");
    assert_eq!(result.kept, 0);
    assert!(!record.exists() && !proof.exists());
    assert!(!profile.journal().exists() && !profile.0.join("agent-turns").exists());
    let id = window_reset_id(&profile.0).unwrap();
    assert_eq!(finish_at_start(&profile.0), None);
    assert_eq!(window_reset_id(&profile.0), Some(id));
    assert_other_data(&profile);
}

#[test]
fn closing_recovery_never_takes_an_active_lease_or_open_journal_data() {
    use codevalanche_safe_reset::{finish_at_start, window_reset_id};

    for name in ["worker-leases/held.json", "events.append.lock", "other.jsonl"] {
        let profile = closing_profile("unfinished");
        let report = profile.reset();
        assert!(report.completed && report.refused.is_empty());
        let next = profile.journal().join(name);
        fs::create_dir_all(next.parent().unwrap()).unwrap();
        fs::write(next, b"still in use").unwrap();
        let data = files(&profile.journal());
        assert_eq!(finish_at_start(&profile.0), None);
        assert_eq!(window_reset_id(&profile.0), None);
        assert_eq!(files(&profile.journal()), data);
        assert_eq!(fs::read(profile.0.join("agent-turns/old.txt")).unwrap(), b"old");
        assert_other_data(&profile);
    }
}

#[test]
fn closing_stop_after_rename_requires_the_same_physical_folder() {
    use codevalanche_safe_reset::{capture_path_identity, finish_at_start, window_reset_id};

    for swapped in [true, false] {
        let profile = closing_profile("interrupted");
        let journal = profile.journal();
        let turns = profile.0.join("agent-turns");
        let pending = json!({
            "schemaVersion": 1, "stateRoot": profile.0, "journalStays": false,
            "targets": [
                {"path": journal, "kind": "directory", "madeAgain": true,
                 "identity": capture_path_identity(&journal).unwrap()},
                {"path": turns, "kind": "directory", "identity": capture_path_identity(&turns).unwrap()}
            ]
        });
        fs::write(profile.0.join(".safe-reset-pending.json"), serde_json::to_vec(&pending).unwrap()).unwrap();
        let anchor = Journal::anchor_for_root(&journal).unwrap();
        fs::rename(anchor, journal.join("reset-anchor.head.json")).unwrap();
        fs::rename(&journal, profile.leftover()).unwrap();
        if swapped {
            fs::rename(profile.leftover(), profile.0.join("original")).unwrap();
            fs::create_dir(profile.leftover()).unwrap();
            fs::write(profile.leftover().join("foreign.txt"), "keep").unwrap();
        }
        fs::create_dir_all(journal.join("worker-leases")).unwrap();
        let result = finish_at_start(&profile.0);
        if swapped {
            assert_eq!(result, None);
            assert_eq!(window_reset_id(&profile.0), None);
            assert_eq!(fs::read(profile.leftover().join("foreign.txt")).unwrap(), b"keep");
            assert!(turns.exists() && journal.exists());
        } else {
            assert_eq!(result.expect("the renamed journal proves the move").kept, 0);
            assert!(window_reset_id(&profile.0).is_some());
            assert!(!turns.exists() && !journal.exists() && !profile.leftover().exists());
        }
        assert_other_data(&profile);
    }
}
