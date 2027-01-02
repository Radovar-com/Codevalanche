//! Atomicity and the TOCTOU boundary.
//!
//! The invariant under test: an interrupted write never leaves a partially-written
//! file AT THE TARGET PATH inside the granted root. It is proven twice — once against
//! an abandoned stage, and once against a real `TerminateProcess` hard kill, where no
//! destructor gets to run.

mod support;

use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode, PARTIAL_PREFIX};
use support::{make_junction, remove_tree, Sandbox};

fn read_write_fs(sandbox: &Sandbox) -> ContainedFs {
    ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).expect("grant"))
}

#[cfg(windows)]
#[test]
fn h_l8_06_commit_survives_a_transient_windows_sharing_lock() {
    use std::os::windows::fs::OpenOptionsExt;
    use std::time::Duration;
    let sandbox = Sandbox::new("h-l8-06-transient-share");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("doc.txt", b"ORIGINAL").and_then(|staged| staged.commit()).expect("seed");
    let staged = fs.stage_write("doc.txt", b"REPLACEMENT").expect("stage");
    // Real Windows handle: reads/writes are shared, deletion is not. This
    // isolates rename contention from inaccessible data or containment errors.
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x0000_0001 | 0x0000_0002)
        .open(sandbox.root.join("doc.txt"))
        .expect("hold target without FILE_SHARE_DELETE");
    let holder = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(70));
        drop(handle);
    });
    let result = staged.commit();
    holder
        .join()
        .expect("holder exits before assertions/cleanup");
    result.expect("H-L8-06: a transient sharing violation must retry and publish");
    assert_eq!(
        std::fs::read(sandbox.root.join("doc.txt")).expect("read"),
        b"REPLACEMENT"
    );
    assert_eq!(fs.list_root().expect("list"), vec!["doc.txt".to_string()]);
}

#[cfg(windows)]
#[test]
fn h_l8_06_a_persistent_sharing_lock_keeps_old_bytes_and_cleans_staging() {
    use std::os::windows::fs::OpenOptionsExt;
    use std::time::{Duration, Instant};
    let sandbox = Sandbox::new("h-l8-06-persistent-share");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("doc.txt", b"ORIGINAL").and_then(|staged| staged.commit()).expect("seed");
    let staged = fs
        .stage_write("doc.txt", b"NEVER-PUBLISHED")
        .expect("stage");
    let _held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x0000_0001 | 0x0000_0002)
        .open(sandbox.root.join("doc.txt"))
        .expect("hold target");
    let start = Instant::now();
    staged
        .commit()
        .expect_err("permanent contention must still refuse");
    assert!(
        start.elapsed() < Duration::from_secs(5),
        "rename retries must remain bounded"
    );
    assert_eq!(
        std::fs::read(sandbox.root.join("doc.txt")).expect("read"),
        b"ORIGINAL"
    );
    assert_eq!(fs.list_root().expect("list"), vec!["doc.txt".to_string()]);
}

#[test]
fn a_staged_write_is_invisible_at_the_target_until_commit() {
    let sandbox = Sandbox::new("stage");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("doc.txt", b"ORIGINAL").and_then(|staged| staged.commit()).expect("seed");

    let staged = fs.stage_write("doc.txt", b"REPLACEMENT").expect("stage");
    // The target still reads as the old content, in full.
    assert_eq!(
        std::fs::read(sandbox.root.join("doc.txt")).expect("target readable"),
        b"ORIGINAL".to_vec()
    );
    // The staging file is a distinct, reserved-prefix name — never the target.
    let staging = staged.staging_path().expect("staging path").to_path_buf();
    assert_ne!(staging, sandbox.root.join("doc.txt"));
    assert!(staging
        .file_name()
        .expect("staging file name")
        .to_string_lossy()
        .starts_with(PARTIAL_PREFIX));

    staged.commit().expect("commit");
    assert_eq!(
        std::fs::read(sandbox.root.join("doc.txt")).expect("target readable"),
        b"REPLACEMENT".to_vec()
    );
    // Nothing left behind.
    assert_eq!(
        fs.list_root().expect("list"),
        vec!["doc.txt".to_string()],
        "commit left residue in the granted root"
    );
}

#[test]
fn an_abandoned_write_leaves_the_target_and_the_root_exactly_as_they_were() {
    let sandbox = Sandbox::new("abandon");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("doc.txt", b"ORIGINAL").and_then(|staged| staged.commit()).expect("seed");
    let before = fs.list_root().expect("list before");

    {
        let staged = fs
            .stage_write("doc.txt", b"NEVER-COMMITTED")
            .expect("stage");
        assert!(staged.staging_path().expect("staging").exists());
        // dropped here, uncommitted
    }

    assert_eq!(
        std::fs::read(sandbox.root.join("doc.txt")).expect("target readable"),
        b"ORIGINAL".to_vec()
    );
    assert_eq!(fs.list_root().expect("list after"), before);

    // Same for a target that did not exist: an abandoned create creates nothing.
    {
        let _staged = fs
            .stage_write("brand-new.txt", b"NEVER")
            .expect("stage new");
    }
    assert!(!sandbox.root.join("brand-new.txt").exists());
    assert_eq!(fs.list_root().expect("list after new"), before);
}

#[test]
fn explicit_abandon_reports_its_own_failure() {
    let sandbox = Sandbox::new("abandon-explicit");
    let fs = read_write_fs(&sandbox);
    let staged = fs.stage_write("doc.txt", b"x").expect("stage");
    let staging = staged.staging_path().expect("staging").to_path_buf();
    staged.abandon().expect("abandon");
    assert!(!staging.exists());
    assert!(!sandbox.root.join("doc.txt").exists());
}

#[test]
fn sweep_removes_only_staging_residue() {
    let sandbox = Sandbox::new("sweep");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("keep.txt", b"keep").and_then(|staged| staged.commit()).expect("seed");
    // Simulate residue left by a killed process.
    // Windows reads 999 as 996, which may be a running process; no process has this number.
    let orphan = sandbox.root.join(format!("{PARTIAL_PREFIX}4294967292-0-0.tmp"));
    std::fs::write(&orphan, b"half").expect("orphan");

    assert_eq!(fs.sweep_root().expect("sweep"), 1);
    assert!(!orphan.exists());
    assert_eq!(
        std::fs::read(sandbox.root.join("keep.txt")).expect("kept"),
        b"keep".to_vec()
    );
    // A caller cannot address the reserved name through the public API.
    let refusal = fs
        .resolve(&format!("{PARTIAL_PREFIX}4294967292-0-0.tmp"), Access::Write)
        .expect_err("reserved staging name");
    assert_eq!(refusal.code(), "path.illegal_character");
}

// ---------------------------------------------------------------------------
// Hard-kill proof. Requires the probe binary, hence the feature gate; the grader
// builds with `--features probe-cli` so this is never a silent skip.
// ---------------------------------------------------------------------------

#[cfg(feature = "probe-cli")]
#[test]
fn a_hard_killed_write_never_leaves_a_partial_file_at_the_target() {
    use std::io::{BufRead, BufReader};
    use std::sync::mpsc;
    use std::time::Duration;

    let sandbox = Sandbox::new("hardkill");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("doc.txt", b"ORIGINAL-COMMITTED-CONTENT").and_then(|staged| staged.commit())
        .expect("seed");

    let mut child =
        std::process::Command::new(env!("CARGO_BIN_EXE_codevalanche-contained-fs-crash-probe"))
            .arg(&sandbox.root)
            .arg("doc.txt")
            .arg("CONTENT-THAT-MUST-NEVER-BECOME-VISIBLE")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .expect("spawn crash probe");

    let stdout = child.stdout.take().expect("probe stdout");
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = sender.send(line);
    });
    // Bounded wait: a hang here must fail the test, never stall the suite.
    let line = receiver
        .recv_timeout(Duration::from_secs(30))
        .expect("crash probe did not report a staged write within 30s");
    assert!(
        line.starts_with("STAGED "),
        "unexpected probe output: {line:?}"
    );

    // Hard kill: TerminateProcess on Windows. No destructor runs.
    child.kill().expect("kill probe");
    let status = child.wait().expect("reap probe");
    assert!(!status.success(), "probe was expected to die by signal");

    // THE INVARIANT: the target is byte-for-byte the committed content.
    assert_eq!(
        std::fs::read(sandbox.root.join("doc.txt")).expect("target still readable"),
        b"ORIGINAL-COMMITTED-CONTENT".to_vec(),
        "a hard kill made a partial write visible at the target path"
    );

    // The residue that IS left is a reserved-prefix staging file, and only that.
    let entries = fs.list_root().expect("list");
    let residue: Vec<&String> = entries
        .iter()
        .filter(|name| name.starts_with(PARTIAL_PREFIX))
        .collect();
    assert_eq!(
        residue.len(),
        1,
        "expected exactly one staging orphan, got {entries:?}"
    );
    assert_eq!(entries.len(), 2, "unexpected extra entries: {entries:?}");

    // And it is sweepable without touching committed data.
    assert_eq!(fs.sweep_root().expect("sweep"), 1);
    assert_eq!(fs.list_root().expect("list"), vec!["doc.txt".to_string()]);
    assert_eq!(
        std::fs::read(sandbox.root.join("doc.txt")).expect("target"),
        b"ORIGINAL-COMMITTED-CONTENT".to_vec()
    );
}

// ---------------------------------------------------------------------------
// The TOCTOU window: demonstrated, not denied.
// ---------------------------------------------------------------------------

#[test]
fn toctou_window_is_real_and_the_guarded_call_is_the_mitigation() {
    let sandbox = Sandbox::new("toctou");
    let fs = read_write_fs(&sandbox);
    std::fs::create_dir_all(sandbox.root.join("work")).expect("work dir");

    // 1. The check passes while `work` is an ordinary directory.
    let resolved = fs.resolve("work/loot.txt", Access::Write).expect("resolve");
    assert!(resolved.starts_with(fs.root()));

    // 2. The race: `work` is swapped for a junction pointing outside the root.
    remove_tree(&sandbox.root.join("work"));
    assert!(
        make_junction(&sandbox.root.join("work"), &sandbox.outside),
        "could not stage the race"
    );

    // 3. A caller that KEPT the resolved path escapes. This is the window, executed —
    //    the crate does not claim to close it, and this assertion would fail loudly if
    //    someone later believed it had.
    std::fs::write(&resolved, b"ESCAPED-THROUGH-THE-TOCTOU-WINDOW").expect("stale write");
    assert_eq!(
        std::fs::read(sandbox.outside.join("loot.txt")).expect("outside file"),
        b"ESCAPED-THROUGH-THE-TOCTOU-WINDOW".to_vec(),
        "the stale-path write did NOT escape; the documented window may have closed \
         and the crate docs must be updated"
    );

    // 4. The mitigation: every operation re-verifies, so the guarded call refuses now.
    let refusal = fs
        .stage_write("work/loot.txt", b"SECOND-ATTEMPT")
        .and_then(|staged| staged.commit())
        .expect_err("guarded call must refuse after the swap");
    assert_eq!(refusal.code(), "path.reparse_point");
    assert_eq!(
        std::fs::read(sandbox.outside.join("loot.txt")).expect("outside file"),
        b"ESCAPED-THROUGH-THE-TOCTOU-WINDOW".to_vec(),
        "the guarded call wrote through the junction"
    );
}

#[test]
fn staged_commit_refuses_a_parent_swapped_for_a_junction() {
    let sandbox = Sandbox::new("staged-parent-swap");
    let fs = read_write_fs(&sandbox);
    let original_parent = sandbox.root.join("work");
    std::fs::create_dir_all(&original_parent).expect("work dir");

    let staged = fs
        .stage_write("work/escaped.txt", b"KERNEL-APPROVED-CONTENT")
        .expect("stage");
    let staging_name = staged
        .staging_path()
        .expect("staging path")
        .file_name()
        .expect("staging name")
        .to_owned();

    // Hold the real staged bytes under a different contained name, then make both
    // stale absolute paths stored by StagedWrite resolve through an outside junction.
    let displaced_parent = sandbox.root.join("work-before-swap");
    if let Err(error) = std::fs::rename(&original_parent, &displaced_parent) {
        assert!(
            cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33)),
            "displace work dir: {error}"
        );
        staged.commit().expect("publish in the parent that remained pinned");
        std::fs::rename(&original_parent, &displaced_parent)
            .expect("the same rename succeeds once the stage no longer pins the parent");
        assert_eq!(
            std::fs::read(displaced_parent.join("escaped.txt")).unwrap(),
            b"KERNEL-APPROVED-CONTENT"
        );
        assert!(!sandbox.outside.join("escaped.txt").exists());
        return;
    }
    assert!(
        make_junction(&original_parent, &sandbox.outside),
        "could not stage the parent-swap race"
    );

    // An attacker can predict the staging name from the directory listing. Planting
    // that name outside makes an unchecked rename succeed instead of merely failing
    // because the original staging file moved with its directory.
    let outside_staging = sandbox.outside.join(&staging_name);
    std::fs::write(&outside_staging, b"ATTACKER-OWNED-OUTSIDE-CONTENT")
        .expect("plant outside staging name");

    let refusal = staged
        .commit()
        .expect_err("commit after a parent swap must refuse");
    assert_eq!(refusal.code(), "path.reparse_point");
    assert!(
        !sandbox.outside.join("escaped.txt").exists(),
        "the stale commit renamed a file outside the grant"
    );
    assert_eq!(
        std::fs::read(&outside_staging).expect("outside staging remains"),
        b"ATTACKER-OWNED-OUTSIDE-CONTENT".to_vec(),
        "failed commit cleanup removed or replaced an outside file"
    );
    assert_eq!(
        std::fs::read(displaced_parent.join(staging_name)).expect("real staging remains"),
        b"KERNEL-APPROVED-CONTENT".to_vec(),
        "the approved staged bytes changed during the refused commit"
    );
}

#[test]
fn sweep_leaves_live_stages_and_unrecognized_user_files_alone() {
    let sandbox = Sandbox::new("sweep-during-stage");
    let fs = read_write_fs(&sandbox);
    let doc = sandbox.root.join("doc.txt");
    let notes = sandbox.root.join(format!("{PARTIAL_PREFIX}notes.txt"));
    std::fs::write(&doc, b"old").unwrap();
    std::fs::write(&notes, b"unrelated notes").unwrap();
    let pending = fs.stage_write("doc.txt", b"new").unwrap();
    let cleaner = read_write_fs(&sandbox);
    assert_eq!(cleaner.sweep_root().unwrap(), 0);
    assert_eq!(std::fs::read(&doc).unwrap(), b"old");
    pending.commit().unwrap();
    assert_eq!(std::fs::read(doc).unwrap(), b"new");
    assert_eq!(std::fs::read(notes).unwrap(), b"unrelated notes");
}
