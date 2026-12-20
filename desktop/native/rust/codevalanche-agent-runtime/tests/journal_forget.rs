//! Delete chat is permanent (Maintainer, 24 Nov 2026): after the chat is deleted,
//! the text of its runs leaves the agent journal too. The other chats' runs
//! stay whole and the journal opens again.
#[path = "support/journal_compaction.rs"]
mod support;
use codevalanche_agent_runtime::{journal_compaction::CompactionOptions, JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use support::*;

const DOOMED: &str = "ZEBRAQUARTZDOOMED";
const KEPT: &str = "ZEBRAQUARTZKEPT";
/// The project every run of these tests is in, unless a test says otherwise.
const PROJECT: &str = "w";

fn template(run: &str) -> Vec<Value> {
    case("first-pass")["input"]["events.jsonl"]["text"]
        .as_str()
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|e| e["runId"] == run)
        .collect()
}

/// One run of the vectors' template, renamed, in `conversation`, with
/// `marker` in its prompt, its output and its answer.
fn append_run(store: &RuntimeStore, from: &str, id: &str, conversation: &str, marker: &str) {
    append_run_in(store, from, id, Some(PROJECT), Some(conversation), None, marker)
}

/// The same, in a named project (or none), in a chat (or none), started by
/// another run (or by a person).
fn append_run_in(store: &RuntimeStore, from: &str, id: &str, project: Option<&str>, conversation: Option<&str>, parent: Option<&str>, marker: &str) {
    for event in template(from) {
        let mut payload: Value = serde_json::from_str(&event["payload"].to_string().replace(from, id)).unwrap();
        match event["kind"].as_str().unwrap() {
            "run.started" => {
                let workspace = payload["workspace"].as_object_mut().unwrap();
                match project {
                    Some(project) => workspace.insert("id".into(), json!(project)),
                    None => workspace.remove("id"),
                };
                match conversation {
                    Some(conversation) => workspace.insert("conversationId".into(), json!(conversation)),
                    None => workspace.remove("conversationId"),
                };
                if let Some(parent) = parent {
                    payload["parentRunId"] = json!(parent);
                }
                payload["goal"] = json!(format!("{marker} goal"));
            }
            "tool.requested" => payload["input"]["prompt"] = json!(format!("please {marker} now")),
            "tool.stdout" => payload["chunk"] = json!(format!("out {marker}\n")),
            "tool.resolved" => payload["output"]["assistantMessage"] = json!(format!("answer {marker}")),
            _ => {}
        }
        store.append(id, event["kind"].as_str().unwrap(), &payload, event["ts"].as_str().unwrap()).unwrap();
    }
}

/// A steer receipt as the receipt store writes it: the steering words, under
/// the run's scope. Only its place and `scope.runId` matter here.
fn plant_receipt(root: &Path, folder: char, run: &str, marker: &str) {
    let dir = root.join("steer-receipts-v1").join(folder.to_string().repeat(64));
    std::fs::create_dir_all(&dir).unwrap();
    let receipt = json!({"receipt": {"scope": {"runId": run}, "message": format!("steer {marker}"), "phase": "accepted"}, "mac": "0"});
    std::fs::write(dir.join(format!("{}.json", "c".repeat(64))), receipt.to_string()).unwrap();
}

fn open_store(root: &Path) -> Arc<RuntimeStore> {
    RuntimeStore::open(JournalConfig {
        root_dir: root.to_owned(),
        owner_id: "journal-forget".into(),
        external_key: None,
        created_at: "2026-09-01T00:00:00.000Z".into(),
    })
    .unwrap()
}

/// Every file under the journal root that holds `needle`, archives unzipped.
fn holders(root: &Path, needle: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut dirs = vec![root.to_owned()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
                continue;
            }
            let mut bytes = std::fs::read(&path).unwrap();
            if path.extension().is_some_and(|e| e == "gz") {
                use std::io::Read;
                let mut text = Vec::new();
                flate2::read::MultiGzDecoder::new(&bytes[..]).read_to_end(&mut text).unwrap();
                bytes = text;
            }
            if bytes.windows(needle.len()).any(|w| w == needle.as_bytes()) {
                found.push(path.strip_prefix(root).unwrap().display().to_string());
            }
        }
    }
    found.sort();
    found
}

fn fresh() -> (tempfile::TempDir, std::path::PathBuf) {
    let owned = std::path::PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"));
    let dir = tempfile::Builder::new().prefix("journal-forget-").tempdir_in(owned).unwrap();
    let root = dir.path().join("journal");
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    (dir, root)
}

#[test]
fn a_deleted_chats_recent_run_loses_its_text_and_the_other_chat_keeps_its_own() {
    let (_dir, root) = fresh();
    let store = open_store(&root);
    // Both runs ended a moment ago: no ordinary pass would touch them yet.
    append_run(&store, "run_recent", "run_doomed_1", "conv_doomed", DOOMED);
    append_run(&store, "run_recent", "run_kept_1", "conv_kept", KEPT);
    let before_doomed = store.read_run("run_doomed_1").unwrap().len();
    let before_kept = store.read_run("run_kept_1").unwrap();
    plant_receipt(&root, 'a', "run_doomed_1", DOOMED);
    plant_receipt(&root, 'b', "run_kept_1", KEPT);
    assert!(!holders(&root, DOOMED).is_empty());

    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 1);
    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 0, "naming it again adds nothing");
    let mut paced = options(case("first-pass"));
    paced.force = false; // the pending list alone must start the pass
    let result = store.compact_journal(paced.clone()).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("committed", "archived"), "{result:?}");

    assert_eq!(holders(&root, DOOMED), Vec::<String>::new(), "no file of the journal holds the deleted chat's words");
    assert!(holders(&root, KEPT).iter().any(|f| f == "events.jsonl"), "the other chat's run is untouched");
    assert!(holders(&root, KEPT).iter().any(|f| f.starts_with("steer-receipts-v1")), "the other chat's steering stays");
    assert_eq!(store.read_run("run_kept_1").unwrap(), before_kept);
    let doomed = store.read_run("run_doomed_1").unwrap();
    assert_eq!(doomed.len(), before_doomed, "the run keeps its events, without text");
    assert_eq!(doomed[0]["payload"]["workspace"]["conversationId"], "conv_doomed", "ids stay");
    store.drain_for_shutdown().unwrap();
    drop(store);

    // The journal opens again, both runs listed; the next pass has nothing left to do.
    let store = open_store(&root);
    assert_eq!(store.list_runs().unwrap().len(), 2);
    let again = store.compact_journal(paced).unwrap();
    assert_ne!(again.outcome, "committed", "{again:?}");
    let list: Value = serde_json::from_slice(&std::fs::read(root.join("events.forgotten-runs.json")).unwrap()).unwrap();
    assert_eq!(list["liveDone"], json!(["run_doomed_1"]));
    store.drain_for_shutdown().unwrap();
}

/// Old runs first go through an ordinary pass, which moves their raw output
/// to an archive; the chat is deleted afterwards.
fn archived_then_forgotten(slice: Option<u64>) {
    let (_dir, root) = fresh();
    let store = open_store(&root);
    append_run(&store, "run_old", "run_doomed_old", "conv_doomed", DOOMED);
    append_run(&store, "run_old", "run_kept_old", "conv_kept", KEPT);
    let mut paced = options(case("first-pass"));
    if let Some(slice) = slice {
        paced.archive_slice_bytes = slice;
    }
    let first = store.compact_journal(paced.clone()).unwrap();
    assert_eq!(first.outcome, "committed", "{first:?}");
    let archived = holders(&root, DOOMED);
    assert!(archived.iter().any(|f| f.ends_with(".jsonl.gz")), "the ordinary pass archived the chat's output: {archived:?}");
    let kept_full = store.read_run_full("run_kept_old").unwrap();

    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 1);
    paced.force = false;
    for _ in 0..3 {
        store.compact_journal(paced.clone()).unwrap();
        if holders(&root, DOOMED).is_empty() {
            break;
        }
    }
    assert_eq!(holders(&root, DOOMED), Vec::<String>::new(), "neither the journal nor an archive holds the deleted chat's words");
    assert_eq!(store.read_run_full("run_kept_old").unwrap(), kept_full, "the other chat's archived output is whole");
    assert!(holders(&root, KEPT).iter().any(|f| f.ends_with(".jsonl.gz")));
    let list: Value = serde_json::from_slice(&std::fs::read(root.join("events.forgotten-runs.json")).unwrap()).unwrap();
    assert_eq!((list["liveDone"].clone(), list["archiveDone"].clone(), list["pending"].clone()),
        (json!(["run_doomed_old"]), json!(["run_doomed_old"]), json!(false)));
    store.drain_for_shutdown().unwrap();
    drop(store);
    let store = open_store(&root);
    assert_eq!(store.list_runs().unwrap().len(), 2);
    assert_eq!(store.read_run_full("run_kept_old").unwrap(), kept_full);
    store.read_run_full("run_doomed_old").unwrap();
    store.drain_for_shutdown().unwrap();
}

#[test]
fn a_deleted_chats_archived_output_leaves_the_archive() {
    archived_then_forgotten(None);
}

#[test]
fn a_deleted_chats_archived_output_leaves_a_sliced_archive() {
    archived_then_forgotten(Some(64));
}

/// The hourly pass, not only the one asked for, finishes the job: a small
/// journal (far below the size the schedule waits for) still loses the
/// deleted chat's words and its steering.
#[test]
fn the_hourly_pass_forgets_a_deleted_chat_in_a_small_journal() {
    use codevalanche_agent_runtime::journal_compaction::schedule;
    let (_dir, root) = fresh();
    let store = open_store(&root);
    append_run(&store, "run_recent", "run_doomed_2", "conv_doomed", DOOMED);
    append_run(&store, "run_recent", "run_kept_2", "conv_kept", KEPT);
    plant_receipt(&root, 'a', "run_doomed_2", DOOMED);
    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 1);
    let mut paced = options(case("first-pass"));
    paced.force = false;
    let attempt = schedule::run_attempt(&store, &schedule::SCHEDULE, paced, false, 1, false, &|_, _, _| {});
    assert_eq!(attempt, schedule::Attempt::Done);
    assert_eq!(holders(&root, DOOMED), Vec::<String>::new());
    assert!(holders(&root, KEPT).iter().any(|f| f == "events.jsonl"));
    let list: Value = serde_json::from_slice(&std::fs::read(root.join("events.forgotten-runs.json")).unwrap()).unwrap();
    assert_eq!(list["pending"], json!(false), "{list}");
    store.drain_for_shutdown().unwrap();
}

/// The app's own options on a journal far smaller than its control files:
/// the ordinary I/O allowance (1.5x what the pass reads) cannot cover a
/// rewrite plus its backup, and a deleted chat must not wait on it.
#[test]
fn a_tiny_journal_with_the_apps_options_still_forgets() {
    let (_dir, root) = fresh();
    let store = open_store(&root);
    for (run, conversation, word) in [("run_a_1", "conv_doomed", "ZEBRAGONE"), ("run_b_1", "conv_kept", "ZEBRASTAYS")] {
        store.append(run, "run.started", &json!({"actor":{"id":"local-user","kind":"local_user"},
            "workspace":{"id":"w","rootRef":"local:C:/repo","conversationId":conversation},"goal":word,"permissionSnapshot":[]}),
            "2026-11-24T10:00:00.000Z").unwrap();
        store.append(run, "run.finished", &json!({"summary": format!("{word} done")}), "2026-11-24T10:00:01.000Z").unwrap();
    }
    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 1);
    let r = store.compact_journal(Default::default()).unwrap();
    assert_eq!((r.outcome, r.reason.as_str()), ("committed", "archived"), "{r:?}");
    let events = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
    assert!(!events.contains("ZEBRAGONE"), "{r:?}");
    store.drain_for_shutdown().unwrap();
}

/// The 1.1.75 drill (24 Nov 2026): a chat deleted minutes after it ran, next
/// to a kept chat from the same minutes. Almost the whole journal is kept
/// (retained) text, so the pass's mandatory reads pass the ordinary 3x read
/// ceiling; a forgetting pass has its own larger ceiling and must not defer.
#[test]
fn a_fresh_journal_mostly_kept_still_forgets_at_once() {
    let (_dir, root) = fresh();
    let store = open_store(&root);
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let long = "kept words ".repeat(400);
    for (run, conversation, word) in [("run_kept_1", "conv_kept", "ZEBRASTAYS"), ("run_doomed_1", "conv_doomed", "ZEBRAGONE"), ("run_kept_2", "conv_kept", "ZEBRASTAYS")] {
        store.append(run, "run.started", &json!({"actor":{"id":"local-user","kind":"local_user"},
            "workspace":{"id":"w","rootRef":"local:C:/repo","conversationId":conversation},"goal":word,"permissionSnapshot":[]}),
            &now).unwrap();
        let text = if conversation == "conv_kept" { format!("{word} {long}") } else { word.to_owned() };
        store.append(run, "run.finished", &json!({"summary": text}), &now).unwrap();
    }
    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 1);
    let r = store.compact_journal(Default::default()).unwrap();
    assert_eq!(r.outcome, "committed", "{r:?}");
    let events = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
    assert!(!events.contains("ZEBRAGONE"), "{r:?}");
    assert!(events.contains("ZEBRASTAYS"));
    store.drain_for_shutdown().unwrap();
}

fn tiny_two_chats(root: &Path) -> Arc<RuntimeStore> {
    let store = open_store(root);
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    for (run, conversation, word) in [("run_a_1", "conv_doomed", "ZEBRAGONE"), ("run_b_1", "conv_kept", "ZEBRASTAYS")] {
        store.append(run, "run.started", &json!({"actor":{"id":"local-user","kind":"local_user"},
            "workspace":{"id":"w","rootRef":"local:C:/repo","conversationId":conversation},"goal":word,"permissionSnapshot":[]}),
            &now).unwrap();
        store.append(run, "run.finished", &json!({"summary": format!("{word} done")}), &now).unwrap();
    }
    store
}

/// What the app runs after Delete chat: passes in a row until the chat is
/// empty, and nothing more once it is.
#[test]
fn forget_now_empties_the_chat_and_stops() {
    let (_dir, root) = fresh();
    let store = tiny_two_chats(&root);
    assert!(store.forget_now(8).unwrap().is_empty(), "nothing named, no pass");
    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 1);
    let passes = store.forget_now(8).unwrap();
    assert!(!passes.is_empty() && passes.len() < 8, "{passes:?}");
    let events = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
    assert!(!events.contains("ZEBRAGONE") && events.contains("ZEBRASTAYS"), "{passes:?}");
    assert!(store.forget_now(8).unwrap().is_empty(), "done: no further pass");
    store.drain_for_shutdown().unwrap();
}

/// The brake: three refusals at the same head and the pass is no longer forced
/// (a small journal is then left alone, not read again every hour); a new
/// deletion forces it again.
#[test]
fn three_refused_forgetting_passes_at_one_head_stop_the_forcing() {
    let (_dir, root) = fresh();
    let store = tiny_two_chats(&root);
    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 1);
    let full = || CompactionOptions { free_bytes: Some(Arc::new(|_| Some(0))), ..CompactionOptions::default() };
    for _ in 0..3 {
        let r = store.compact_journal(full()).unwrap();
        assert_eq!((r.outcome, r.reason.as_str()), ("refused", "insufficient_space"), "{r:?}");
    }
    let r = store.compact_journal(CompactionOptions::default()).unwrap();
    assert_eq!((r.outcome, r.reason.as_str()), ("skipped", "below_threshold"), "braked: {r:?}");
    assert!(store.forget_now(8).unwrap().is_empty(), "braked: no pass in a row either");
    assert_eq!(store.forget_conversation(PROJECT, "conv_kept").unwrap(), 1, "a new deletion");
    let passes = store.forget_now(8).unwrap();
    assert!(passes.iter().any(|r| r.outcome == "committed"), "forced again: {passes:?}");
    assert!(!std::fs::read_to_string(root.join("events.jsonl")).unwrap().contains("ZEBRAGONE"));
    store.drain_for_shutdown().unwrap();
}

/// What a run holds, as the app reads it back: every event, text included.
fn whole(store: &RuntimeStore, run: &str) -> Vec<Value> {
    store.read_run(run).unwrap()
}

/// The pass a pending forget starts by itself, with the vectors' clock: the
/// runs are recent there, so nothing but the forgetting touches them.
fn forgetting_pass(store: &RuntimeStore) {
    let mut paced = options(case("first-pass"));
    paced.force = false;
    let result = store.compact_journal(paced).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("committed", "archived"), "{result:?}");
}

// 24 Nov 2026, found before 1.1.75 was published: the journal named a deleted
// chat's runs by the chat id alone. Every project older than 11 Oct 2026 has
// a chat whose id is `default` (the reference system: 40 projects, 5 of them with
// runs in the live journal), so deleting one project's `default` chat emptied
// the runs of every project's: prompt, output, answer, and with them the
// diffs and the undo data the events carry.
#[test]
fn the_same_chat_id_in_another_project_is_another_chat_and_keeps_everything() {
    let (_dir, root) = fresh();
    let store = open_store(&root);
    append_run_in(&store, "run_recent", "run_a_default", Some("cws_a"), Some("default"), None, DOOMED);
    append_run_in(&store, "run_recent", "run_b_default", Some("cws_b"), Some("default"), None, KEPT);
    append_run_in(&store, "run_recent", "run_c_default", Some("cws_c"), Some("default"), None, "ZEBRAQUARTZTHIRD");
    let (before_b, before_c) = (whole(&store, "run_b_default"), whole(&store, "run_c_default"));

    assert_eq!(store.forget_conversation("cws_a", "default").unwrap(), 1, "one run: project A's");
    forgetting_pass(&store);

    assert_eq!(holders(&root, DOOMED), Vec::<String>::new(), "project A's default chat lost its words");
    assert!(whole(&store, "run_b_default") == before_b, "project B's default chat keeps every event as it was: prompt, output, answer, diff");
    assert!(whole(&store, "run_c_default") == before_c, "and project C's");
    assert!(holders(&root, KEPT).iter().any(|f| f == "events.jsonl"));
    let list: Value = serde_json::from_slice(&std::fs::read(root.join("events.forgotten-runs.json")).unwrap()).unwrap();
    assert_eq!(list["runs"], json!(["run_a_default"]), "only project A's run was ever named");
    store.drain_for_shutdown().unwrap();
}

// A deleted chat that cannot be tied to a project forgets nothing, and a run
// whose first event names no project is never forgotten by a chat id.
#[test]
fn without_a_project_on_either_side_nothing_is_named() {
    let (_dir, root) = fresh();
    let store = open_store(&root);
    append_run_in(&store, "run_recent", "run_in_project", Some("cws_a"), Some("default"), None, KEPT);
    append_run_in(&store, "run_recent", "run_no_project", None, Some("default"), None, "ZEBRAQUARTZNOPROJECT");
    // No project, an empty project, an empty chat: none of them names a run.
    for (project, chat) in [("", "default"), ("cws_a", ""), ("cws_unknown", "default")] {
        assert_eq!(store.forget_conversation(project, chat).unwrap(), 0, "{project:?} {chat:?}");
    }
    assert_eq!(store.forget_conversations(&Default::default()).unwrap(), 0);
    assert!(store.forget_now(8).unwrap().is_empty(), "nothing named, no pass");
    assert!(!root.join("events.forgotten-runs.json").exists(), "no list was written");
    // Deleting the chat in its project does not reach the run that names no project.
    assert_eq!(store.forget_conversation("cws_a", "default").unwrap(), 1);
    let list: Value = serde_json::from_slice(&std::fs::read(root.join("events.forgotten-runs.json")).unwrap()).unwrap();
    assert_eq!(list["runs"], json!(["run_in_project"]));
    store.drain_for_shutdown().unwrap();
}

// The Coordinator starts agents that work in their own chats: on the owner's
// PC 6 of 9 runs started by another run are in ANOTHER chat. Deleting the
// chat that started them must leave theirs whole. A run with no chat of its
// own (a subagent) belongs to the chat that started it and goes with it.
#[test]
fn a_run_started_from_the_deleted_chat_keeps_its_text_when_it_has_its_own_chat() {
    let (_dir, root) = fresh();
    let store = open_store(&root);
    append_run_in(&store, "run_recent", "run_coordinator", Some(PROJECT), Some("conv_doomed"), None, DOOMED);
    append_run_in(&store, "run_recent", "run_agent", Some(PROJECT), Some("conv_agent"), Some("run_coordinator"), KEPT);
    append_run_in(&store, "run_recent", "run_subagent", Some(PROJECT), None, Some("run_coordinator"), "ZEBRAQUARTZSUBAGENT");
    let before_agent = whole(&store, "run_agent");

    assert_eq!(store.forget_conversation(PROJECT, "conv_doomed").unwrap(), 2, "the chat's run and its chat-less subagent");
    let list: Value = serde_json::from_slice(&std::fs::read(root.join("events.forgotten-runs.json")).unwrap()).unwrap();
    assert_eq!(list["runs"], json!(["run_coordinator", "run_subagent"]));
    forgetting_pass(&store);
    assert_eq!(holders(&root, DOOMED), Vec::<String>::new());
    assert_eq!(holders(&root, "ZEBRAQUARTZSUBAGENT"), Vec::<String>::new());
    assert!(whole(&store, "run_agent") == before_agent, "the agent's own chat keeps every event as it was");
    store.drain_for_shutdown().unwrap();
}

/// A crash after the chat deletion but before the background journal pass,
/// followed by replacing the project metadata with an older snapshot.
#[test]
fn restored_project_names_the_deleted_run_on_the_next_journal_open() {
    use codevalanche_conversations::{archive, conversations, Context, ProjectsContext};
    let (dir, root) = fresh();
    let ctx = Context::new(ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-12-11T22:00:00.000Z".into(),
        authorization: None,
    });
    let project = codevalanche_projects::registry::handle(
        &ctx.projects, "POST", None, &Default::default(), &json!({"name":"Synthetic restore"}),
    ).unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let marker = format!("ERASE{}", uuid::Uuid::new_v4().simple());
    let deleted = conversations::create(&ctx, wid, &json!({"title":marker})).unwrap();
    let cid = deleted["id"].as_str().unwrap();
    let creator = ctx.creator_root(wid, "workspace.read").unwrap();
    let before = std::fs::read(creator.join("conversations.json")).unwrap();
    let store = open_store(&root);
    append_run_in(&store, "run_recent", "run_deleted", Some(wid), Some(cid), None, &marker);
    append_run_in(&store, "run_recent", "run_retained", Some("other-project"), Some(cid), None, KEPT);
    let retained = store.read_run_full("run_retained").unwrap();
    archive::erase::erase(&ctx, wid, cid).unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);
    assert!(!holders(&root, &marker).is_empty(), "retained until compaction");
    std::fs::rename(creator.join("archive-deletions.json"), dir.path().join("after-delete.json")).unwrap();
    std::fs::write(creator.join("conversations.json"), &before).unwrap();

    let fresh = Context::new(ctx.projects.clone());
    let store = open_store(&root);
    let deleted = archive::deletion::deleted_by_project(&fresh);
    assert_eq!(store.forget_conversations(&deleted).unwrap(), 1);
    store.forget_now(8).unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);
    let store = open_store(&root);
    assert!(holders(&root, &marker).is_empty());
    assert_eq!(store.read_run_full("run_retained").unwrap(), retained);
    assert_eq!(store.forget_conversations(&deleted).unwrap(), 0);
    store.drain_for_shutdown().unwrap();
}
