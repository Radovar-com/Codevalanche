//! Settings > Storage: the categories, the worktrees, the links never
//! followed, the time budget and the low-disk line.
use super::*;
use serde_json::{to_value, Value};
use std::fs;

fn write(path: &Path, bytes: usize) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, vec![7u8; bytes]).unwrap();
}

fn category<'a>(value: &'a Value, id: &str) -> &'a Value {
    value["categories"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap()
}

#[test]
fn every_known_folder_lands_in_its_category() {
    assert_eq!(classify(".creator-workspaces"), Category::Conversations);
    assert_eq!(classify(".creator-workspaces-automations-demo"), Category::Conversations);
    assert_eq!(classify("agent-events-v2"), Category::Conversations);
    assert_eq!(classify("agent-turns"), Category::Conversations);
    assert_eq!(classify("claude-local-sessions"), Category::Sessions);
    assert_eq!(classify("fs-journal"), Category::Sessions);
    assert_eq!(classify("codex-api-key-homes"), Category::Sessions);
    assert_eq!(classify("codevalanche-models"), Category::Runtime);
    assert_eq!(classify("codevalanche-natural-voices"), Category::Runtime);
    assert_eq!(classify("creator-models"), Category::Runtime);
    assert_eq!(classify("Code Cache"), Category::Caches);
    assert_eq!(classify("GPUCache"), Category::Caches);
    assert_eq!(classify("logs"), Category::Caches);
    assert_eq!(classify("debug.log"), Category::Caches);
    assert_eq!(classify("auth"), Category::Other);
    assert_eq!(classify("Preferences"), Category::Other);
}

#[test]
fn measure_sums_each_category_and_names_its_largest_folders() {
    let root = tempfile::tempdir().unwrap();
    let p = root.path();
    write(&p.join(".creator-workspaces/acct/cws_1/.creator/conversations.json"), 300);
    write(&p.join("agent-turns/a.json"), 200);
    write(&p.join("claude-local-sessions/s.jsonl"), 50);
    write(&p.join("codevalanche-models/m/model.gguf"), 4000);
    write(&p.join("Cache/data_0"), 70);
    write(&p.join("logs/main.log"), 30);
    write(&p.join("Preferences"), 5);

    let value = to_value(measure(p, None, 42, Duration::from_secs(30))).unwrap();
    assert_eq!(value["ok"], true);
    assert_eq!(value["checkedAtMs"], 42);
    assert_eq!(value["partial"], false);
    assert_eq!(value["totalBytes"], 4655);
    assert_eq!(category(&value, "conversations")["bytes"], 500);
    assert_eq!(category(&value, "sessions")["bytes"], 50);
    assert_eq!(category(&value, "runtime")["bytes"], 4000);
    assert_eq!(category(&value, "caches")["bytes"], 100);
    assert_eq!(category(&value, "other")["bytes"], 5);
    // Largest first.
    let items = category(&value, "conversations")["items"].as_array().unwrap();
    assert_eq!(items[0]["name"], ".creator-workspaces");
    assert_eq!(items[0]["bytes"], 300);
    assert_eq!(items[1]["name"], "agent-turns");
    assert_eq!(value["categories"].as_array().unwrap().len(), 5);
}

#[test]
fn worktrees_inside_projects_count_as_sessions_not_conversations() {
    let root = tempfile::tempdir().unwrap();
    let p = root.path();
    write(&p.join(".creator-workspaces/acct/cws_1/README.md"), 100);
    write(&p.join(".creator-workspaces/acct/cws_1/.creator-worktrees/fix-login/src/a.rs"), 900);
    write(&p.join(".creator-workspaces/acct/cws_1/.creator-worktrees/new-ui/b.rs"), 600);

    let value = to_value(measure(p, None, 0, Duration::from_secs(30))).unwrap();
    assert_eq!(category(&value, "conversations")["bytes"], 100);
    let sessions = category(&value, "sessions");
    assert_eq!(sessions["bytes"], 1500);
    assert_eq!(sessions["worktrees"], 2);
    assert_eq!(sessions["items"][0]["name"], "fix-login");
    assert_eq!(value["totalBytes"], 1600);
}

#[test]
fn only_the_largest_folders_are_named_but_all_are_counted() {
    let root = tempfile::tempdir().unwrap();
    let p = root.path();
    for (i, name) in ["Cache", "Code Cache", "GPUCache", "logs", "diagnostics", "tmp", "Network"].iter().enumerate() {
        write(&p.join(name).join("f"), 10 * (i + 1));
    }
    let value = to_value(measure(p, None, 0, Duration::from_secs(30))).unwrap();
    let caches = category(&value, "caches");
    assert_eq!(caches["itemCount"], 7);
    assert_eq!(caches["items"].as_array().unwrap().len(), TOP_ITEMS);
    assert_eq!(caches["bytes"], 280);
}

#[test]
fn a_model_store_outside_the_profile_counts_as_runtime() {
    let profile = tempfile::tempdir().unwrap();
    let store = tempfile::tempdir().unwrap();
    write(&store.path().join("big.gguf"), 1234);
    let value = to_value(measure(profile.path(), Some(store.path()), 0, Duration::from_secs(30))).unwrap();
    assert_eq!(category(&value, "runtime")["bytes"], 1234);
    // A store inside the profile is already counted once.
    write(&profile.path().join("codevalanche-models/x.gguf"), 10);
    let inside = profile.path().join("codevalanche-models");
    let value = to_value(measure(profile.path(), Some(&inside), 0, Duration::from_secs(30))).unwrap();
    assert_eq!(category(&value, "runtime")["bytes"], 10);
}

#[cfg(unix)]
#[test]
fn links_are_never_followed() {
    let profile = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    write(&outside.path().join("huge.bin"), 5000);
    std::os::unix::fs::symlink(outside.path(), profile.path().join("logs")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("huge.bin"), profile.path().join("x.log")).unwrap();
    let value = to_value(measure(profile.path(), None, 0, Duration::from_secs(30))).unwrap();
    assert_eq!(value["totalBytes"], 0);
}

#[test]
fn a_walk_past_its_budget_stops_and_says_so() {
    let root = tempfile::tempdir().unwrap();
    write(&root.path().join("logs/a.log"), 10);
    let value = to_value(measure(root.path(), None, 0, Duration::ZERO)).unwrap();
    assert_eq!(value["partial"], true);
}

#[test]
fn a_missing_profile_measures_nothing_without_failing() {
    let root = tempfile::tempdir().unwrap();
    let value = to_value(measure(&root.path().join("absent"), None, 0, Duration::from_secs(30))).unwrap();
    assert_eq!(value["ok"], true);
    assert_eq!(value["totalBytes"], 0);
}

#[test]
fn the_disk_line_is_low_under_ten_gigabytes() {
    let gb = 1024 * 1024 * 1024u64;
    assert_eq!(to_value(disk_value(Some((9 * gb, 500 * gb)))).unwrap()["low"], true);
    assert_eq!(to_value(disk_value(Some((10 * gb, 500 * gb)))).unwrap()["low"], false);
    assert_eq!(to_value(disk_value(Some((9 * gb, 500 * gb)))).unwrap()["freeBytes"], 9 * gb);
    assert_eq!(to_value(disk_value(None)).unwrap(), Value::Null);
}

#[test]
fn the_real_drive_reports_free_and_total_space() {
    let root = tempfile::tempdir().unwrap();
    let (free, total) = disk_space(root.path()).expect("disk space");
    assert!(total > 0 && free <= total);
}
