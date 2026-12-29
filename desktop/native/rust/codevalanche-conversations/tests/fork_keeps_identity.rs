//! A branch and a side chat show the conversation they were made from: each message once, by the
//! same author, in the same order. The rows go through the native fork, the native report and the
//! projection Studio draws. A copy stopped at any write leaves its source as it was.

#[path = "support/profil.rs"]
mod profil;

use codevalanche_conversations::{
    conversations,
    messages::{self, AppendAuthority, Message},
    projection::{self, HandoffRun, HandoffScope, ProjectionOwner, ReportOptions, SourceSnapshot},
    Context, Result,
};
use codevalanche_fs_atomic::io_scope::{Observer, Scope};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    path::Path,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

const RUN: &str = "run_missions_346e";
const BODY: &str = "Correct the title";

struct Owner;
impl ProjectionOwner for Owner {
    fn sources(&self, _: &Context, _: &str, _: &str) -> Result<SourceSnapshot> {
        Ok(serde_json::from_value(json!({
            "activity": {"entries": []}, "agentLoops": {"runs": []}, "assistantHistory": {"turns": []},
            "readiness": null, "canonicalEvidence": {"state": "missing"}
        }))
        .unwrap())
    }
    fn handoff_run(&self, _: &HandoffScope<'_>) -> Result<HandoffRun> {
        unreachable!("no handoff here")
    }
}

fn at(ms: u32) -> String {
    format!("2026-12-05T09:{:02}:{:02}.{:03}Z", ms / 60_000, ms / 1000 % 60, ms % 1000)
}

fn row(id: &str, role: &str, body: &str, ms: u32, run: Option<&str>) -> Value {
    json!({"id": id, "role": role, "title": "Row", "body": body, "createdAt": at(ms), "runId": run})
}
fn prompt(body: &str, ms: u32) -> Value {
    row(&format!("desktop-run-user:{RUN}"), "user", body, ms, Some(RUN))
}
fn answer(ms: u32) -> Value {
    row(&format!("desktop-run-assistant:{RUN}"), "assistant", "Done", ms, Some(RUN))
}
fn steer(ms: u32) -> Value {
    row(&format!("desktop-run-steer:{RUN}:intent_1"), "user", BODY, ms, None)
}
/// As the Coordinator's correction is written: an assistant row whose id says whose words they are.
fn delivered(ms: u32) -> Value {
    row(&format!("missions-delivered:{RUN}:intent_1"), "assistant", BODY, ms, None)
}

fn write(ctx: &Context, wid: &str, cid: &str, rows: &[Value]) {
    for value in rows {
        let mut value = value.clone();
        value["conversationId"] = json!(cid);
        let message: Message = serde_json::from_value(value).unwrap();
        messages::append(ctx, wid, cid, &[message], AppendAuthority::Runtime).unwrap();
    }
}

fn entries(ctx: &Context, wid: &str, cid: &str) -> Value {
    let report = projection::report(ctx, wid, cid, &ReportOptions::default(), &Owner).unwrap();
    serde_json::to_value(report).unwrap()["entries"].take()
}

/// `(role, words, whose words)` of every message Studio draws from the report, in its order.
fn on_screen(ctx: &Context, wid: &str, cid: &str) -> Vec<(String, String, String)> {
    let module = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts");
    let script = "import{readFileSync}from'node:fs';import{pathToFileURL}from'node:url';\
        const{projectCodevalancheStudioConversationTurns:project}=await import(pathToFileURL(process.argv[1]).href);\
        const serverEntries=JSON.parse(readFileSync(0,'utf8'));const from=new Map(serverEntries.map(e=>[e.id,e.from??'']));\
        console.log(JSON.stringify(project({serverEntries,localEntries:[]}).map(t=>[t.role,t.body,from.get(t.serverEntryId)])))";
    let mut child = Command::new(std::env::var_os("FN4_NODE_EXECUTABLE").expect("set FN4_NODE_EXECUTABLE"))
        .args(["--input-type=module", "-e", script])
        .arg(module)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(&serde_json::to_vec(&entries(ctx, wid, cid)).unwrap()).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

fn profile() -> (tempfile::TempDir, Context, String) {
    let temp = tempfile::tempdir().unwrap();
    let ctx = profil::context(&temp.path().join("creator-desktop"), profil::TENANT, profil::OWNER);
    let wid = profil::generate(&ctx).workspace;
    (temp, ctx, wid)
}
fn conversation(ctx: &Context, wid: &str) -> String {
    conversations::create(ctx, wid, &json!({"title": "Source"})).unwrap()["id"].as_str().unwrap().into()
}
fn copy(ctx: &Context, wid: &str, cid: &str, request: Value) -> String {
    projection::fork(ctx, wid, cid, &request, &Owner).unwrap()["id"].as_str().unwrap().into()
}

/// A branch, a side chat, and a branch of the branch, each read like the source.
fn reads_the_same(rows: &[Value]) {
    let (_temp, ctx, wid) = profile();
    let source = conversation(&ctx, &wid);
    write(&ctx, &wid, &source, rows);
    let expected = on_screen(&ctx, &wid, &source);
    assert!(!expected.is_empty());
    let branch = copy(&ctx, &wid, &source, json!({}));
    let side = copy(&ctx, &wid, &source, json!({"sideChat": true}));
    let second = copy(&ctx, &wid, &branch, json!({}));
    for (kind, id) in [("branch", branch), ("side chat", side), ("branch of the branch", second)] {
        assert_eq!(on_screen(&ctx, &wid, &id), expected, "{kind}");
    }
    assert_eq!(on_screen(&ctx, &wid, &source), expected, "the source");
}

#[test]
fn a_correction_of_the_coordinator_stays_one_message_and_the_coordinators() {
    reads_the_same(&[prompt("Task", 0), steer(2000), delivered(2400)]);
    reads_the_same(&[prompt("Task", 0), delivered(2400), answer(3000)]);
    reads_the_same(&[delivered(2400)]);
}

#[test]
fn a_message_that_waited_and_the_turn_it_started_stay_one() {
    reads_the_same(&[row("missions-queued:1", "assistant", "Next", 0, None), prompt("Next", 1000), answer(2000)]);
    reads_the_same(&[
        row("missions-queued:1", "assistant", "First", 0, None),
        row("missions-queued:2", "assistant", "Second", 10, None),
        prompt("First\n\nSecond", 1000),
    ]);
}

#[test]
fn a_message_sent_while_the_agent_worked_stays_above_its_answer() {
    reads_the_same(&[prompt("Task", 0), steer(2000), answer(3000)]);
    reads_the_same(&[prompt("Task", 0), answer(1000), steer(2000)]);
    // The cut the answer keeps names the message by its id.
    let mut cut = answer(3000);
    cut["body"] = json!("Before. After.");
    cut["steerSegments"] = json!([{"steerMessageId": format!("desktop-run-steer:{RUN}:intent_1"), "at": 8}]);
    reads_the_same(&[prompt("Task", 0), steer(2000), cut]);
}

#[test]
fn a_message_between_agents_keeps_its_place_inside_the_turn() {
    let peer = row("agent-coordination:entry_1", "assistant", "From Peer (cwc_peer), run run_p:\n\nReady.", 1500, None);
    reads_the_same(&[prompt("Task", 0), peer, answer(3000)]);
}

#[test]
fn messages_of_one_moment_keep_the_order_shown() {
    for count in [10, 11, 12, 105] {
        let rows: Vec<_> = (0..count)
            .map(|i| row(&format!("row-{i:08}"), ["user", "assistant"][i % 2], &format!("Text {i}"), 0, None))
            .collect();
        reads_the_same(&rows);
    }
    // Written in another order than the one the screen settles on.
    reads_the_same(&[row("c", "user", "C", 0, None), row("a", "user", "A", 0, None), row("b", "user", "B", 0, None)]);
    reads_the_same(&[steer(0), row("zz", "user", "Mine", 0, None), delivered(0), row("aa", "user", "Other", 0, None)]);
}

#[test]
fn the_same_words_sent_twice_stay_two_messages() {
    reads_the_same(&[row("a", "user", "Repeat", 0, None), row("b", "user", "Repeat", 1000, None)]);
    let mut again = delivered(3000);
    again["id"] = json!(format!("missions-delivered:{RUN}:intent_2"));
    reads_the_same(&[prompt("Task", 0), steer(2000), delivered(2400), again, answer(4000)]);
}

#[test]
fn a_branch_up_to_a_message_ends_where_the_screen_showed_it() {
    let (_temp, ctx, wid) = profile();
    let source = conversation(&ctx, &wid);
    write(&ctx, &wid, &source, &[row("c", "user", "C", 0, None), row("a", "user", "A", 0, None), row("b", "user", "B", 0, None)]);
    let shown = on_screen(&ctx, &wid, &source);
    let branch = copy(&ctx, &wid, &source, json!({"sourceMessageId": "message:b"}));
    assert_eq!(on_screen(&ctx, &wid, &branch), shown[..2]);
}

/// A copy an earlier version made: every row renumbered `fork-<copy>-<index>-<n>`.
#[test]
fn an_earlier_copy_of_more_than_ten_messages_reads_in_order() {
    let (_temp, ctx, wid) = profile();
    let id = conversation(&ctx, &wid);
    let rows: Vec<Message> = (0..12)
        .map(|i| {
            let mut value = row(&format!("fork-{id}-{i}-u{i}"), "user", &format!("Text {i}"), 0, None);
            value["conversationId"] = json!(id);
            value["originConversationId"] = json!("cwc_original");
            serde_json::from_value(value).unwrap()
        })
        .collect();
    messages::append(&ctx, &wid, &id, &rows, AppendAuthority::Fork).unwrap();
    let words: Vec<_> = on_screen(&ctx, &wid, &id).into_iter().map(|t| t.1).collect();
    assert_eq!(words, (0..12).map(|i| format!("Text {i}")).collect::<Vec<_>>());
}

/// The profile stops being written at one write and stays so, as after a crash or on a full disk.
struct StopsAt {
    seen: AtomicUsize,
    at: usize,
}
impl Observer for StopsAt {
    fn transfer(&self, _: &str, _: &Path, _: u64, write: bool, requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>) -> io::Result<usize> {
        if write && self.seen.fetch_add(1, Ordering::SeqCst) >= self.at {
            return Err(io::Error::other("stopped here"));
        }
        operation(requested)
    }
    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
}

#[test]
fn a_copy_stopped_at_any_write_leaves_the_source_whole_and_can_be_made_again() {
    let rows = [prompt("Task", 0), steer(2000), delivered(2400), answer(3000)];
    let mut stopped = 0;
    for point in 0.. {
        let (temp, ctx, wid) = profile();
        let source = conversation(&ctx, &wid);
        write(&ctx, &wid, &source, &rows);
        let before = messages::list_raw(&ctx, &wid, &source).unwrap();
        let expected = on_screen(&ctx, &wid, &source);
        let known: Vec<_> = conversations::list(&ctx, &wid, "include").unwrap().iter().map(|c| c["id"].clone()).collect();
        let stop = Arc::new(StopsAt { seen: AtomicUsize::new(0), at: point });
        let done = Scope::run(Some(Scope::new(stop.clone(), "fork")), || projection::fork(&ctx, &wid, &source, &json!({}), &Owner));
        // What a restart reads.
        let ctx = profil::context(&temp.path().join("creator-desktop"), profil::TENANT, profil::OWNER);
        assert_eq!(messages::list_raw(&ctx, &wid, &source).unwrap(), before, "write {point}");
        for made in conversations::list(&ctx, &wid, "include").unwrap().iter().filter(|c| !known.contains(&c["id"])) {
            let copied = messages::list(&ctx, &wid, made["id"].as_str().unwrap()).unwrap();
            assert!([0, rows.len()].contains(&copied.len()), "write {point}: a copy with {} of {} messages", copied.len(), rows.len());
        }
        let again = copy(&ctx, &wid, &source, json!({}));
        assert_eq!(on_screen(&ctx, &wid, &again), expected, "write {point}");
        if stop.seen.load(Ordering::SeqCst) <= point {
            done.unwrap();
            break;
        }
        stopped += 1;
    }
    eprintln!("stopped at {stopped} writes");
    assert!(stopped > 1);
}

/// A question, its answer and messages sent into the run can share a moment; ordering them must
/// not depend on which two are compared first (the standard sort panics when it does).
#[test]
fn many_messages_of_one_moment_open_and_copy() {
    let (_temp, ctx, wid) = profile();
    let source = conversation(&ctx, &wid);
    let mut rows = Vec::new();
    for run in 0..20 {
        let id = format!("run_{run}");
        rows.push(row(&format!("desktop-run-steer:{id}:s"), "user", &format!("more {run}"), 0, None));
        rows.push(row(&format!("desktop-run-assistant:{id}"), "assistant", &format!("answer {run}"), 0, Some(&id)));
        rows.push(row(&format!("desktop-run-user:{id}"), "user", &format!("question {run}"), 0, Some(&id)));
    }
    write(&ctx, &wid, &source, &rows);
    let words = |cid: &str| {
        entries(&ctx, &wid, cid).as_array().unwrap().iter()
            .map(|e| e["body"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
    };
    let shown = words(&source);
    assert_eq!(shown.len(), rows.len());
    for run in 0..20 {
        let at = |what: &str| shown.iter().position(|w| *w == format!("{what} {run}")).unwrap();
        assert!(at("question") < at("answer"), "run {run}");
    }
    assert_eq!(words(&copy(&ctx, &wid, &source, json!({}))), shown);
}

#[test]
fn edit_sent_message_copies_only_earlier_turns() {
    let (_temp, ctx, wid) = profile();
    let source = conversation(&ctx, &wid);
    let next = "run_edit_2";
    write(&ctx, &wid, &source, &[
        prompt("First", 0), answer(1000),
        row("desktop-run-user:run_edit_2", "user", "Second", 2000, Some(next)),
        row("desktop-run-assistant:run_edit_2", "assistant", "Later", 3000, Some(next)),
    ]);
    let original = entries(&ctx, &wid, &source);
    let edit = |id: &str| projection::fork(&ctx, &wid, &source, &json!({
        "sourceMessageId": format!("message:{id}"), "beforeSourceMessage": true
    }), &Owner);
    let first = edit(&format!("desktop-run-user:{RUN}")).unwrap();
    assert_eq!(first["forkedFromConversationId"], source);
    assert!(first["forkedFromRunId"].is_null());
    assert!(first["forkedFromMessageId"].is_null());
    assert!(messages::list(&ctx, &wid, first["id"].as_str().unwrap()).unwrap().is_empty());

    let middle = edit("desktop-run-user:run_edit_2").unwrap();
    assert_eq!(middle["forkedFromMessageId"], format!("desktop-run-assistant:{RUN}"));
    assert_eq!(middle["forkedFromRunId"], RUN);
    let rows = messages::list(&ctx, &wid, middle["id"].as_str().unwrap()).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|m| m.origin_conversation_id.as_deref() == Some(source.as_str())
        && m.run_id.as_deref() == Some(RUN)));
    assert_eq!(entries(&ctx, &wid, &source), original);
}

#[test]
fn edit_sent_message_refuses_an_ambiguous_cut() {
    let (_temp, ctx, wid) = profile();
    let source = conversation(&ctx, &wid);
    write(&ctx, &wid, &source, &[prompt("First", 0), steer(500), answer(1000)]);
    for id in ["", " ", "missing", &format!("desktop-run-assistant:{RUN}"),
               &format!("desktop-run-steer:{RUN}:intent_1")] {
        assert!(projection::fork(&ctx, &wid, &source, &json!({
            "sourceMessageId": id, "beforeSourceMessage": true
        }), &Owner).is_err());
    }
    assert!(projection::fork(&ctx, &wid, &source, &json!({"beforeSourceMessage":true}), &Owner).is_err());
}
