//! What a compaction of the journal must refuse, put back, or leave alone.
#[path = "support/journal_compaction.rs"]
mod support;
use codevalanche_agent_runtime::journal_compaction::retire_committed_backups;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use support::*;

const LEDGER: &str = "events.archive-ledger.json";

fn compacted() -> Laid {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    assert_eq!(store.compact_journal(options(case)).unwrap().outcome, "committed");
    drop(store);
    laid
}

/// The journal opens and gives back every run, or the reason it does not.
fn whole(root: &Path) -> Result<(), String> {
    let owned = root.to_owned();
    let store = codevalanche_agent_runtime::store::RuntimeStore::open(codevalanche_agent_runtime::store::JournalConfig {
        root_dir: owned,
        owner_id: "fn3-journal-compaction".into(),
        external_key: None,
        created_at: "2026-09-01T00:00:00.000Z".into(),
    })
    .map_err(|error| error.message)?;
    for run in vectors()["runs"].as_array().unwrap() {
        store.read_run_full(run.as_str().unwrap()).map_err(|error| error.message)?;
    }
    Ok(())
}
fn files(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap()).map(|entry| (entry.file_name().into_string().unwrap(), std::fs::read(entry.path()).unwrap())).collect()
}
fn backups(root: &Path) -> Vec<String> {
    let Ok(dir) = std::fs::read_dir(root.join("backups")) else { return vec![] };
    let mut names: Vec<String> = dir.map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names
}
/// A pass killed at `step`; what `then` does happens first.
fn killed(root: &Path, step: &'static str, then: impl Fn() + Send + Sync + 'static) {
    let store = open(root);
    let mut options = options(case("first-pass"));
    options.fault = Some(Arc::new(move |now: &str| {
        if now == step {
            then();
        }
        now == step
    }));
    store.compact_journal(options).unwrap_err();
}

#[test]
fn a_changed_or_missing_record_of_what_was_archived_is_refused() {
    let laid = compacted();
    let root = &laid.root;
    let keep = |name: &str| (root.join(name), read(root, name));
    let (journal, ledger) = (keep("events.jsonl"), keep(LEDGER));
    whole(root).unwrap();
    let stub = journal.1.lines().find(|line| line.contains(r#""runId":"run_old""#) && line.contains(r#""chunk":"""#)).unwrap();
    std::fs::write(&journal.0, journal.1.replace(stub, &stub.replace(r#""chunk":"""#, r#""chunk":"x""#))).unwrap();
    assert!(whole(root).is_err(), "a changed line");
    std::fs::write(&journal.0, &journal.1).unwrap();
    whole(root).unwrap();
    let mut other: Value = serde_json::from_str(&ledger.1).unwrap();
    other["rewrittenCount"] = json!(other["rewrittenCount"].as_u64().unwrap() - 1);
    std::fs::write(&ledger.0, other.to_string()).unwrap();
    assert!(whole(root).is_err(), "a changed count");
    std::fs::remove_file(&ledger.0).unwrap();
    assert!(whole(root).is_err(), "no record at all");
    std::fs::write(&ledger.0, &ledger.1).unwrap();
    whole(root).unwrap();
}

#[test]
fn a_second_pass_and_a_pass_over_young_runs_change_nothing() {
    let laid = compacted();
    let before = files_of_the_journal(&laid.root);
    let again = open(&laid.root).compact_journal(options(case("first-pass"))).unwrap();
    assert_eq!((again.outcome, again.reason.as_str()), ("skipped", "nothing_to_archive"));
    assert_eq!(files_of_the_journal(&laid.root), before);

    let laid = lay(case("first-pass"));
    let before = files_of_the_journal(&laid.root);
    let mut young = options(case("first-pass"));
    young.now_ms = Some(1_788_220_800_000); // 2026-09-01, before any run of the journal
    let result = open(&laid.root).compact_journal(young).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("skipped", "nothing_to_archive"));
    assert_eq!(files_of_the_journal(&laid.root), before);
    assert_eq!(backups(&laid.root), Vec::<String>::new());
}
fn files_of_the_journal(root: &Path) -> Vec<String> {
    ["events.jsonl", "events.audit.jsonl", "events.head.json"].map(|name| read(root, name)).to_vec()
}

#[cfg(unix)]
#[test]
fn a_link_in_the_journal_folder_sends_nothing_elsewhere() {
    for planted in ["backups", "archive"] {
        let laid = lay(case("first-pass"));
        let outside = laid.dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("sentinel.txt"), "unchanged").unwrap();
        let before = files_of_the_journal(&laid.root);
        let store = open(&laid.root);
        std::os::unix::fs::symlink(&outside, laid.root.join(planted)).unwrap();
        let error = store.compact_journal(options(case("first-pass"))).unwrap_err();
        assert!(error.message.contains("codevalanche_agent_journal_path_link_refused"), "{planted}: {}", error.message);
        drop(store);
        assert_eq!(files(&outside), BTreeMap::from([("sentinel.txt".to_owned(), b"unchanged".to_vec())]), "{planted}");
        assert_eq!(files_of_the_journal(&laid.root), before, "{planted}");
        assert!(!laid.root.join(LEDGER).exists(), "{planted}");
        assert!(leftovers(&laid.root).iter().all(|name| !name.contains("compacting")), "{planted}");
    }
}

#[test]
fn a_swap_cut_midway_over_a_damaged_new_journal_puts_the_old_one_back() {
    let laid = lay(case("first-pass"));
    let root = laid.root.clone();
    let before = files_of_the_journal(&root);
    let live = root.join("events.jsonl");
    killed(&root, "events-renamed", move || {
        let mut bytes = std::fs::read(&live).unwrap();
        bytes[5] ^= 1;
        std::fs::write(&live, bytes).unwrap();
    });
    // A finished pass of an older version left its own; it waits for the swap too.
    let needed = backups(&root).remove(0);
    let older = "journal-20261001T000000Z-oldcommit".to_owned();
    std::fs::create_dir(root.join("backups").join(&older)).unwrap();
    for (name, bytes) in files(&root.join("backups").join(&needed)) {
        std::fs::write(root.join("backups").join(&older).join(name), bytes).unwrap();
    }
    let label = root.join("backups").join(&older).join("backup.json");
    let mut value: Value = serde_json::from_slice(&std::fs::read(&label).unwrap()).unwrap();
    value["state"] = json!("committed");
    std::fs::write(label, value.to_string()).unwrap();
    assert_eq!(retire_committed_backups(&root), 0, "the swap still needs its backup");
    let mut both = vec![needed, older];
    both.sort();
    assert_eq!(backups(&root), both);
    whole(&root).unwrap();
    assert_eq!(files_of_the_journal(&root), before);
    assert!(!root.join(LEDGER).exists() && !root.join("events.compaction.json").exists());
    assert_eq!(retire_committed_backups(&root), 2, "nothing needs either copy any more");
    assert_eq!(backups(&root), Vec::<String>::new());
    let next = open(&root).compact_journal(options(case("first-pass"))).unwrap();
    // The cut pass spent this journal's reading allowance: the next one waits, and changes nothing.
    assert_eq!((next.outcome, next.reason.as_str()), ("deferred", "read_budget_infeasible"));
    assert_eq!(files_of_the_journal(&root), before);
    whole(&root).unwrap();
}

#[test]
fn only_a_finished_passs_own_backup_goes() {
    let laid = lay(case("first-pass"));
    let root = &laid.root;
    killed(root, "backup-written", || {});
    let prepared = backups(root).remove(0);
    let plant = |name: &str, change: Option<Value>, more: Option<&str>| {
        let dir = root.join("backups").join(name);
        std::fs::create_dir(&dir).unwrap();
        for (file, bytes) in files(&root.join("backups").join(&prepared)) {
            std::fs::write(dir.join(file), bytes).unwrap();
        }
        let label = dir.join("backup.json");
        match change {
            None => std::fs::remove_file(label).unwrap(),
            Some(change) => {
                let mut value: Value = serde_json::from_slice(&std::fs::read(&label).unwrap()).unwrap();
                value.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
                std::fs::write(label, value.to_string()).unwrap();
            }
        }
        if let Some(more) = more {
            std::fs::write(dir.join(more), "the owner's own file").unwrap();
        }
    };
    let [old, kept, unlabelled, foreign] = ["oldcommit", "oldkept", "nolabel", "foreign"].map(|name| format!("journal-20261001T000000Z-{name}"));
    plant(&old, Some(json!({"state":"committed"})), None);
    plant(&kept, Some(json!({"state":"committed","retained":"post_swap_walk_unclean:planted"})), None);
    plant(&unlabelled, None, None);
    plant(&foreign, Some(json!({"state":"committed"})), Some("notes.txt"));
    let strangers = files(&root.join("backups").join(&foreign));

    assert_eq!(open(root).compact_journal(options(case("first-pass"))).unwrap().outcome, "committed");
    let mut left = vec![kept, unlabelled, foreign.clone()];
    left.sort();
    assert_eq!(backups(root), left, "the finished pass's backup and an older one's go");
    assert_eq!(files(&root.join("backups").join(&foreign)), strangers, "nothing of a folder with someone else's file");
}

#[test]
fn the_unhidden_copy_a_put_back_journal_came_from_goes_at_the_next_start() {
    let laid = lay(case("first-pass"));
    let root = laid.root.clone();
    let before = files_of_the_journal(&root);
    let live = root.join("events.jsonl");
    killed(&root, "events-renamed", move || {
        let mut bytes = std::fs::read(&live).unwrap();
        bytes[5] ^= 1;
        std::fs::write(&live, bytes).unwrap();
    });
    whole(&root).unwrap();
    assert_eq!(files_of_the_journal(&root), before);
    assert_eq!(retire_committed_backups(&root), 1, "nothing needs the copy any more");
    assert_eq!(backups(&root), Vec::<String>::new());
    assert_eq!(files_of_the_journal(&root), before);
    whole(&root).unwrap();
}

#[test]
fn a_damaged_list_of_what_an_archive_holds_is_refused_not_read_as_empty() {
    let laid = compacted();
    let root = &laid.root;
    let file = std::fs::read_dir(root.join("archive")).unwrap().map(|entry| entry.unwrap().path())
        .find(|path| path.to_string_lossy().ends_with(".index.json")).unwrap();
    let good: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    whole(root).unwrap();
    let damages: [(&str, fn(&mut Value)); 16] = [
        ("no parts", |index| index["members"] = json!([])),
        ("a part missing its runs", |index| { index["members"][0].as_object_mut().unwrap().remove("runIds"); }),
        ("runs that are no list", |index| index["members"][0]["runIds"] = json!("run_old")),
        ("no runs", |index| index["members"][0]["runIds"] = json!([])),
        ("runs that are no names", |index| index["members"][0]["runIds"] = json!([7])),
        ("a run named twice", |index| { let first = index["members"][0]["runIds"][0].clone(); index["members"][0]["runIds"] = json!([first, first]); }),
        ("a part moved", |index| index["members"][0]["offset"] = json!(1)),
        ("fewer records", |index| index["records"] = json!(index["records"].as_u64().unwrap() - 1)),
        ("another archive", |index| index["archive"] = json!("archive/other.jsonl.gz")),
        ("nothing at all", |index| *index = Value::Null),
        ("another pass", |index| index["passId"] = json!("other")),
        ("another sum", |index| index["sha256"] = json!("other")),
        ("fewer bytes", |index| index["bytes"] = json!(index["bytes"].as_u64().unwrap() - 1)),
        ("a part of no size", |index| index["members"][0]["bytes"] = json!(-1)),
        ("a part of half records", |index| index["members"][0]["records"] = json!(1.1)),
        ("lines that end before they start", |index| index["members"][0]["lastLine"] = json!(0)),
    ];
    for (name, damage) in damages {
        let mut index = good.clone();
        damage(&mut index);
        std::fs::write(&file, index.to_string()).unwrap();
        assert_eq!(whole(root), Err("codevalanche_agent_journal_archive_index_mismatch".into()), "{name}");
    }
    std::fs::write(&file, good.to_string()).unwrap();
    whole(root).unwrap();
}

/// The list is well formed and adds up, but does not say where the parts are.
#[test]
fn a_part_of_an_archive_is_never_given_back_cut_short() {
    let laid = compacted();
    let root = &laid.root;
    let read = |run: &str| open(root).read_run_full(run).map_err(|error| error.message);
    let good = read("run_old").unwrap();
    let file = std::fs::read_dir(root.join("archive")).unwrap().map(|entry| entry.unwrap().path())
        .find(|path| path.to_string_lossy().ends_with(".index.json")).unwrap();
    let index: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let whole = &index["members"][0];
    let (bytes, records) = (whole["bytes"].as_u64().unwrap(), whole["records"].as_u64().unwrap());
    let (first, last) = (whole["firstLine"].as_u64().unwrap(), whole["lastLine"].as_u64().unwrap());
    for cut in [1, bytes / 2, bytes - 1] {
        let mut index = index.clone();
        index["members"] = json!([
            {"offset":0,"bytes":cut,"firstLine":first,"lastLine":last - 2,"records":records - 2,"runIds":["run_old"]},
            {"offset":cut,"bytes":bytes - cut,"firstLine":last - 1,"lastLine":last,"records":2,"runIds":["run_old_ids"]},
        ]);
        std::fs::write(&file, index.to_string()).unwrap();
        assert!(read("run_old").is_err(), "cut at {cut}");
        assert!(read("run_old_ids").is_err(), "cut at {cut}");
    }
    // A name that is not in the part takes nothing from the run that is.
    let mut index = index.clone();
    index["members"][0]["runIds"] = json!(["run_old", "run_elsewhere"]);
    std::fs::write(&file, index.to_string()).unwrap();
    assert_eq!(read("run_old").unwrap(), good);
}
