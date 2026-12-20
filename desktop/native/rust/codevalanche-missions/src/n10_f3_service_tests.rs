//! n10 F3 (K11.1, K11.11, K11.12; F3.6, F3.17, F3.18): the one memory
//! service in `memory.rs`, on real folders. Rotation at 200 KiB, a plain note
//! from 180 files (the mandate's card, realigned to the native rule: no card),
//! the files made with the project, the folder in the app's data when the
//! project has no `docs/project-memory` (its repository stays clean), an
//! existing `docs/project-memory` kept where it is, old entries read as
//! `coordinator_note` from `legacy`, and one project's memory never in
//! another's prompt.
use std::path::{Path, PathBuf};

use crate::memory::{self, append_line, append_line_at, base_for, create_for_project, entries, in_repo, label, text, write_file, ROOT};

/// 2026-11-15T12:00:00Z.
const NOV_15: i64 = 1_794_744_000_000;

fn folder(base: &Path) -> PathBuf {
    base.join(ROOT)
}

fn repo_with_memory() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(folder(dir.path())).unwrap();
    dir
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn n10_f3_12_rotation_at_200kib() {
    let repo = repo_with_memory();
    let base = repo.path();
    let old = "- 2026-11-01 [app_fact]: an old line of the agents' log\n".repeat(3_800);
    assert!(old.len() > 200 * 1024);
    std::fs::write(folder(base).join("agents-log.md"), &old).unwrap();
    let appended = append_line_at(base, "agents-log.md", "- 2026-11-15 [app_fact]: the newest line", NOV_15).unwrap();
    assert_eq!(appended.rotated.as_deref(), Some("agents-log-202611.md"), "{appended:?}");
    assert_eq!(std::fs::read_to_string(folder(base).join("agents-log-202611.md")).unwrap(), old, "nothing lost: closed as it was");
    assert_eq!(text(base, "agents-log.md").unwrap().unwrap(), "- 2026-11-15 [app_fact]: the newest line\n");
    let index = text(base, "MEMORY.md").unwrap().unwrap();
    assert!(index.contains("agents-log-202611.md"), "the index names the closed file: {index}");
    // The same month again: the closed file keeps its name, the next gets its own.
    std::fs::write(folder(base).join("agents-log.md"), &old).unwrap();
    let again = append_line_at(base, "agents-log.md", "- 2026-11-15 [app_fact]: one more", NOV_15).unwrap();
    assert_eq!(again.rotated.as_deref(), Some("agents-log-202611-2.md"));
    assert_eq!(std::fs::read_to_string(folder(base).join("agents-log-202611.md")).unwrap(), old);
}

#[test]
fn n10_f3_12b_a_short_file_is_appended_not_rotated() {
    let repo = repo_with_memory();
    let base = repo.path();
    append_line(base, "agents-log.md", "- a").unwrap();
    let second = append_line(base, "agents-log.md", "- b").unwrap();
    assert_eq!(second.rotated, None);
    assert_eq!(text(base, "agents-log.md").unwrap().unwrap(), "- a\n- b\n");
    assert_eq!(text(base, "missing.md").unwrap(), None, "an absent file is None");
}

#[test]
fn n10_f3_13_card_at_180_files() {
    let repo = repo_with_memory();
    let base = repo.path();
    for i in 0..178 {
        std::fs::write(folder(base).join(format!("topic-{i:03}.md")), "- a note\n").unwrap();
    }
    let below = append_line(base, "MEMORY.md", "- 2026-11-15: still below").unwrap();
    assert_eq!(below.files_note, None, "180 files are not reached yet (178 + MEMORY.md)");
    let at = append_line(base, "topic-new.md", "- 2026-11-15: the 180th file").unwrap();
    let note = at.files_note.expect("from 180 files a plain note says so");
    assert!(note.contains("180"), "{note}");
    // Native rule: no card. The note is a line of the index, written once.
    let index = text(base, "MEMORY.md").unwrap().unwrap();
    assert_eq!(index.matches("files in this memory folder").count(), 1, "{index}");
    let after = append_line(base, "topic-000.md", "- 2026-11-15: another").unwrap();
    assert!(after.files_note.is_some());
    assert_eq!(text(base, "MEMORY.md").unwrap().unwrap().matches("files in this memory folder").count(), 1, "said once");
    assert_eq!(std::fs::read_dir(folder(base)).unwrap().count(), 180, "nothing deleted");
}

#[test]
fn n10_f3_14_memory_created_with_project() {
    let data = tempfile::tempdir().unwrap();
    let repo = tempfile::tempdir().unwrap();
    let base = base_for(repo.path(), data.path(), "ws_new");
    create_for_project(&base).unwrap();
    for name in ["MEMORY.md", "rules.md", "goal.md"] {
        assert!(folder(&base).join(name).is_file(), "{name}");
    }
    // Created once: what is there is never overwritten.
    write_file(&base, "rules.md", "- 2026-11-15 [owner_decision, message m1]: keep it\n").unwrap();
    create_for_project(&base).unwrap();
    assert!(text(&base, "rules.md").unwrap().unwrap().contains("keep it"));
}

#[test]
fn n10_f3_17_app_data_root_leaves_repo_clean() {
    let data = tempfile::tempdir().unwrap();
    let repo = tempfile::tempdir().unwrap();
    git(repo.path(), &["init", "-q"]);
    std::fs::write(repo.path().join("app.txt"), "x").unwrap();
    git(repo.path(), &["add", "."]);
    git(repo.path(), &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    let base = base_for(repo.path(), data.path(), "ws_repo");
    assert!(base.starts_with(data.path()), "{base:?}");
    assert!(!in_repo(&base, repo.path()));
    create_for_project(&base).unwrap();
    for i in 0..5 {
        append_line(&base, "agents-log.md", &format!("- 2026-11-15 [app_fact, agent a{i}]: done")).unwrap();
    }
    assert_eq!(git(repo.path(), &["status", "--porcelain", "--untracked-files=all"]), "", "the repository stays clean");
    assert!(!repo.path().join("docs").exists());
    assert_eq!(text(&base, "agents-log.md").unwrap().unwrap().lines().count(), 5);
    assert!(label(&base, repo.path()).starts_with(&data.path().to_string_lossy().to_string()), "the prompt names the real folder");
}

#[test]
fn n10_f3_18_existing_docs_memory_stays_in_place() {
    let data = tempfile::tempdir().unwrap();
    let repo = repo_with_memory();
    std::fs::write(folder(repo.path()).join("MEMORY.md"), "# Project memory\n\n- 2026-10-01: an old note\n").unwrap();
    let base = base_for(repo.path(), data.path(), "ws_docs");
    assert_eq!(base, repo.path(), "the project's own folder is used");
    assert!(in_repo(&base, repo.path()));
    assert_eq!(label(&base, repo.path()), "docs/project-memory/");
    append_line(&base, "MEMORY.md", "- 2026-11-15: a new note").unwrap();
    assert_eq!(
        std::fs::read_to_string(folder(repo.path()).join("MEMORY.md")).unwrap(),
        "# Project memory\n\n- 2026-10-01: an old note\n- 2026-11-15: a new note\n"
    );
    assert_eq!(std::fs::read_dir(data.path()).unwrap().count(), 0, "nothing moved to the app's data");
}

#[test]
fn n10_f3_21_legacy_entries_still_read() {
    let old = "# Project memory\n\n- 2026-10-01: use blue buttons\n- 2026-10-02: a note\n  on two lines\n- 2026-11-15 [owner_decision, message m7]: no pushes on Friday\n";
    let read = entries(old);
    assert_eq!(read.len(), 3, "{read:?}");
    assert_eq!((read[0]["kind"].as_str(), read[0]["source"].as_str()), (Some("coordinator_note"), Some("legacy")));
    assert_eq!(read[0]["date"], "2026-10-01");
    assert_eq!(read[0]["text"], "use blue buttons");
    assert_eq!(read[1]["text"], "a note\non two lines");
    assert_eq!((read[2]["kind"].as_str(), read[2]["source"].as_str()), (Some("owner_decision"), Some("message m7")));
    // The Memory view reads the same entries.
    let repo = repo_with_memory();
    std::fs::write(folder(repo.path()).join("MEMORY.md"), old).unwrap();
    let file = memory::read(repo.path(), "MEMORY.md").unwrap().unwrap();
    assert_eq!(file["entries"].as_array().unwrap().len(), 3);
    assert_eq!(file["content"], old, "the file itself is unchanged");
}

#[test]
fn n10_f3_22_project_memory_is_isolated() {
    let data = tempfile::tempdir().unwrap();
    let (repo_a, repo_b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let a = base_for(repo_a.path(), data.path(), "ws_a");
    let b = base_for(repo_b.path(), data.path(), "ws_b");
    assert_ne!(a, b);
    create_for_project(&a).unwrap();
    create_for_project(&b).unwrap();
    append_line(&a, "rules.md", "- 2026-11-15 [owner_decision, message ma]: RULE_OF_A").unwrap();
    append_line(&b, "rules.md", "- 2026-11-15 [owner_decision, message mb]: RULE_OF_B").unwrap();
    let prompt = memory::coordinator_prompt(&b);
    assert!(prompt.contains("RULE_OF_B") && !prompt.contains("RULE_OF_A"), "{prompt}");
    // An id cannot reach another project's folder.
    for id in ["../ws_a", "ws_a/..", "..", "ws:a"] {
        let other = base_for(repo_b.path(), data.path(), id);
        assert!(other.starts_with(data.path().join(memory::APP_DATA_DIR)) && other != a, "{id}: {other:?}");
    }
}

#[cfg(test)]
mod f3_v1_memory_tests {
    //! #36 F3-V1: a memory file that exists but cannot be read is never
    //! replaced by an empty one plus the new line.
    //!
    //! Moved from the shell with the append itself (K11.1): the same tests on
    //! the one memory service.
    use crate::memory::{append_line_in, replace_for_test};
    use std::path::Path;

    fn append_memory_line(dir: &Path, file: &str, line: &str) -> crate::MissionsResult<()> {
        append_line_in(dir, file, line, 1_794_744_000_000).map(|_| ())
    }

    fn replace_memory_file(dir: &Path, file: &str, bytes: &[u8]) -> std::io::Result<()> {
        replace_for_test(dir, file, bytes)
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".tmp")).collect()
    }

    #[test]
    fn n10_f3_v1_a_memory_file_that_cannot_be_read_is_never_overwritten() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project-memory");
        std::fs::create_dir_all(&dir).unwrap();
        // Not UTF-8: `read_to_string` fails although the notes are there.
        let notes = [b"# Project memory\n\n- kept note \xff\xfe\n".as_slice()].concat();
        std::fs::write(dir.join("MEMORY.md"), &notes).unwrap();
        let refused = append_memory_line(&dir, "MEMORY.md", "- new note").expect_err("an unreadable memory file is not written");
        assert_eq!(refused.code, "missions_memory_unreadable");
        assert_eq!(std::fs::read(dir.join("MEMORY.md")).unwrap(), notes, "the notes were replaced (F3-V1)");
        assert!(leftovers(&dir).is_empty());
    }

    /// A link whose target is gone reads as "not found", but the name is
    /// taken: only a destination confirmed absent starts a new file.
    #[cfg(unix)]
    #[test]
    fn n10_f3_v1_a_dangling_link_is_not_an_absent_file() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project-memory");
        std::fs::create_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(temp.path().join("gone.md"), dir.join("rules.md")).unwrap();
        let refused = append_memory_line(&dir, "rules.md", "- a rule").expect_err("a dangling link is not an absent file");
        assert_eq!(refused.code, "missions_memory_unreadable");
        assert!(std::fs::symlink_metadata(dir.join("rules.md")).unwrap().file_type().is_symlink());
        assert!(leftovers(&dir).is_empty());
    }

    /// Witnesses: a missing file starts with its header; a readable one
    /// keeps every line and gets the new one at the end.
    #[test]
    fn n10_f3_v1_witness_absent_starts_readable_appends() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project-memory");
        append_memory_line(&dir, "MEMORY.md", "- first").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("MEMORY.md")).unwrap(), "# Project memory\n\n- first\n");
        std::fs::write(dir.join("topic.md"), "- old").unwrap();
        append_memory_line(&dir, "topic.md", "- new").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("topic.md")).unwrap(), "- old\n- new\n");
        assert!(leftovers(&dir).is_empty());
    }

    /// F3-V2 N3: two agents saving a note at the same moment both keep it.
    #[test]
    fn n10_f3_v2_concurrent_appends_keep_every_line() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project-memory");
        std::fs::create_dir_all(&dir).unwrap();
        let workers: Vec<_> = (0..8)
            .map(|w| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    for n in 0..25 {
                        append_memory_line(&dir, "MEMORY.md", &format!("- note {w}-{n}")).unwrap();
                    }
                })
            })
            .collect();
        workers.into_iter().for_each(|w| w.join().unwrap());
        let text = std::fs::read_to_string(dir.join("MEMORY.md")).unwrap();
        let lost: Vec<String> = (0..8).flat_map(|w| (0..25).map(move |n| format!("- note {w}-{n}")))
            .filter(|line| !text.lines().any(|l| l == line)).collect();
        assert!(lost.is_empty(), "{} of 200 notes were lost, e.g. {:?}", lost.len(), lost.first());
        assert!(leftovers(&dir).is_empty());
    }

    /// F3-V2 N2: a failed publish removes only the temporary file it made.
    #[test]
    fn n10_f3_v2_a_failed_publish_leaves_no_temporary_file() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project-memory");
        // The destination name is a non-empty folder: the rename fails.
        std::fs::create_dir_all(dir.join("MEMORY.md").join("inside")).unwrap();
        std::fs::write(dir.join(".someone-else.tmp"), "not ours").unwrap();
        assert!(replace_memory_file(&dir, "MEMORY.md", b"- note\n").is_err());
        assert_eq!(leftovers(&dir), vec![".someone-else.tmp".to_owned()], "only our own temporary file is removed");
        assert!(dir.join("MEMORY.md").join("inside").is_dir());
    }
}

/// RV5 N1: a rule taken out of rules.md is read and written under the one
/// lock, so lines appended at the same time are all kept.
#[test]
fn n10_f3_15e_removing_a_rule_keeps_lines_written_meanwhile() {
    let base = tempfile::tempdir().unwrap();
    let old = "- 2026-11-01 [owner_decision, message m1]: OLD rule\n  its second line";
    write_file(base.path(), "rules.md", &format!("# Owner's rules\n\n{old}\n- 2026-11-02 [owner_decision, message m2]: KEEP rule\n")).unwrap();
    let writer = {
        let base = base.path().to_path_buf();
        std::thread::spawn(move || {
            for i in 0..60 {
                append_line(&base, "rules.md", &format!("- 2026-11-03 [owner_decision, message n{i}]: NEW_{i:02}")).unwrap();
            }
        })
    };
    memory::remove_entry(base.path(), "rules.md", old).unwrap();
    writer.join().unwrap();
    let rules = text(base.path(), "rules.md").unwrap().unwrap();
    assert!(!rules.contains("OLD rule") && !rules.contains("its second line"), "{rules}");
    assert!(rules.contains("KEEP rule"));
    assert_eq!((0..60).filter(|i| rules.contains(&format!("NEW_{i:02}"))).count(), 60, "{rules}");
    assert!(memory::remove_entry(base.path(), "rules.md", old).is_err(), "gone: nothing else is removed");
}

/// RV5 N2 (K11.8): rules that still hold are never closed away from the
/// prompt; past 200 KiB rules.md keeps growing up to the file limit.
#[test]
fn n10_f3_12c_rules_and_goal_never_rotate() {
    let base = tempfile::tempdir().unwrap();
    let first = "- 2026-01-01 [owner_decision, message m0]: FIRST_RULE still holds\n";
    let filler: String = (0..1_700).map(|i| format!("- 2026-01-02 [owner_decision, message m{i}]: rule {i} {}\n", "x".repeat(80))).collect();
    write_file(base.path(), "rules.md", &format!("{first}{filler}")).unwrap();
    assert!(text(base.path(), "rules.md").unwrap().unwrap().len() > 200 * 1024);
    let done = append_line_at(base.path(), "rules.md", "- 2026-11-15 [owner_decision, message mz]: LAST_RULE", 1_794_744_000_000).unwrap();
    assert_eq!(done.rotated, None);
    let rules = text(base.path(), "rules.md").unwrap().unwrap();
    assert!(rules.contains("FIRST_RULE") && rules.contains("LAST_RULE"));
    assert!(std::fs::read_dir(base.path().join(memory::ROOT)).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with("rules-2")));
    assert!(crate::memory::coordinator_prompt(base.path()).contains("LAST_RULE"), "the newest rule leads the prompt");
}
