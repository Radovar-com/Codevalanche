//! A whole exchange over the shell's real stores (FN-4, the coordination
//! ledger, the prompt queue), with the run journal and the queue owner as
//! doubles: A sends, both chats show the line, B's queue holds the woken
//! turn and the settle wake is asked; B reads its inbox; a stopped B holds
//! the next message.
use super::*;
use codevalanche_agent_runtime::workspace::{
    ports::{self, ClaimRecoveryEvidence, QueueRunStatus, Scope},
    queue,
};
use codevalanche_projects::{registry, ProjectsResult};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    sync::atomic::{AtomicUsize, Ordering},
};

struct Runs(RefCell<HashMap<String, Value>>);
impl RunStates for Runs {
    fn state(&self, run_id: &str) -> Value {
        self.0.borrow().get(run_id).cloned().unwrap_or_else(|| json!({"runId":run_id,"degradedEvents":[]}))
    }
    fn started(&self, _: &str) -> Vec<String> {
        let mut ids: Vec<String> = self.0.borrow().keys().cloned().collect();
        ids.sort();
        ids
    }
}
#[derive(Default)]
struct Owner {
    wakes: AtomicUsize,
    held: std::sync::atomic::AtomicBool,
}
struct Guard;
impl ports::QueueAdmissionGuard for Guard {}
impl ports::QueueRunOwner for Owner {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn ports::QueueAdmissionGuard + 'a>> {
        Ok(Box::new(Guard))
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(QueueRunStatus::Unknown)
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn wake(&self, _: &Scope<'_>) {
        self.wakes.fetch_add(1, Ordering::SeqCst);
    }
    fn holds_automatic(&self, _: &Scope<'_>) -> bool {
        self.held.load(Ordering::SeqCst)
    }
}

fn run(run_id: &str, workspace: &str, conversation: &str, root: &str, status: &str) -> Value {
    json!({"runId":run_id,"actor":{"id":"local-user"},"workspace":{"id":workspace,"conversationId":conversation,"rootRef":format!("local:{root}")},
        "status":status,"degradedEvents":[],"engine":{"selectedModelId":"anthropic-cli:claude-sonnet","modelChoice":{"harnessId":"claude-code"}},
        "startedAt":"2026-10-30T12:00:00.000Z","toolCalls":[{"capabilityId":"external_agent.run","input":{"selectedModelId":"anthropic-cli:claude-sonnet",
        "modelChoice":{"driverId":"anthropic-cli","connectionId":"a","harnessId":"claude-code","modelId":"claude-sonnet"},"mode":"write"}}]})
}

fn call(run_id: &str, root: &std::path::Path, tool: &str, call_id: &str, arguments: Value) -> ToolCall {
    ToolCall {
        run_id: run_id.into(),
        workspace_id: String::new(),
        workspace_root: root.into(),
        conversation_id: String::new(),
        call_id: call_id.into(),
        tool: tool.into(),
        arguments: arguments.as_object().cloned().unwrap_or_default(),
        cancelled: Arc::new(|| false),
    }
}

#[test]
fn a_message_shows_in_both_chats_wakes_the_recipient_and_a_stopped_one_holds_it() {
    let base = std::env::var_os("FN3_TEST_ROOT").map(std::path::PathBuf::from).unwrap_or_else(|| {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.fn3-tools/test-profiles")
    });
    std::fs::create_dir_all(&base).unwrap();
    let temp = tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("workspaces"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-30T12:00:00.000Z".into(),
        authorization: None,
    };
    for dir in [&ctx.storage_root, &ctx.profile_dir, &ctx.home_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let manifest = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Peer fixture"})).unwrap()["workspace"].clone();
    let wid = manifest["id"].as_str().unwrap().to_owned();
    let root = ctx.root(&manifest).unwrap();
    let root_text = root.to_string_lossy().into_owned();
    let store = codevalanche_conversations::Context::new(ctx.clone());
    let create = |title: &str| {
        codevalanche_conversations::conversations::create(&store, &wid, &json!({"title":title})).unwrap()["id"].as_str().unwrap().to_owned()
    };
    let (a, b) = (create("Coordinator"), create("Fix the slider"));
    let runs = Runs(RefCell::new(HashMap::from([
        ("run_a".to_owned(), run("run_a", &wid, &a, &root_text, "running")),
        ("run_b".to_owned(), run("run_b", &wid, &b, &root_text, "finished")),
    ])));
    let owner = Owner::default();
    let scope = |conversation: &str| RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: wid.clone(),
        workspace_root: root.clone(),
        conversation_id: conversation.into(),
    };
    let ports = || ShellPorts { projects: ctx.clone(), workspace_id: wid.clone(), runs: &runs, owner: &owner };
    let enabled = service::Enablement { messaging: true, workspace_ids: vec![] };

    // A sends to B, which is idle: started, one line in each chat, one woken
    // turn on B's queue and the settle wake.
    let host = resolve(&enabled, &scope(&a), "run_a", ports()).expect("A's host");
    let link = format!("codevalanche://conversation/{b}");
    let sent = execute(&host, &call("run_a", &root, "codevalanche_send_message", "7", json!({"conversationId":link,"message":"Use the new token."}))).unwrap();
    assert_eq!(sent["ok"], true, "{sent}");
    let receipt = &sent["result"];
    assert_eq!(receipt["delivery"], "started");
    assert_eq!(receipt["to"], format!("[Fix the slider](codevalanche://conversation/{b})"));
    let id = receipt["messageId"].as_str().unwrap().to_owned();
    let lines = |conversation: &str| {
        messages::list(&store, &wid, conversation).unwrap().into_iter().map(|m| serde_json::to_value(m).unwrap()).collect::<Vec<_>>()
    };
    let in_b = lines(&b);
    assert_eq!(in_b.len(), 1);
    assert_eq!(in_b[0]["id"], format!("agent-coordination:{id}"));
    assert_eq!(in_b[0]["body"], format!("From Coordinator ({a}), run run_a:\n\nUse the new token."));
    let in_a = lines(&a);
    assert_eq!(in_a.len(), 1);
    assert_eq!(in_a[0]["id"], format!("agent-coordination:sent:{id}"));
    assert_eq!(in_a[0]["body"], format!("To Fix the slider ({b}), run run_a:\n\nUse the new token."));
    let queued = queue::read(&ctx, &manifest, &b).unwrap();
    let rows = queued["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["payload"]["id"], format!("peer_{id}"));
    assert!(rows[0]["payload"]["body"].as_str().unwrap().starts_with(&format!("Codevalanche: a message from the conversation \"Coordinator\" (codevalanche://conversation/{a}).")));
    assert_eq!(owner.wakes.load(Ordering::SeqCst), 1);

    // The same call again is the same message: no second line, no second row.
    let again = execute(&host, &call("run_a", &root, "codevalanche_send_message", "7", json!({"conversationId":b,"message":"Use the new token."}))).unwrap();
    assert_eq!(again["result"]["messageId"], id.as_str());
    assert_eq!(lines(&b).len(), 1);
    assert_eq!(queue::read(&ctx, &manifest, &b).unwrap()["rows"].as_array().unwrap().len(), 1);

    // B's run reads its inbox: the message, acknowledged for that run.
    runs.0.borrow_mut().insert("run_b".into(), run("run_b", &wid, &b, &root_text, "running"));
    let reader = resolve(&enabled, &scope(&b), "run_b", ports()).expect("B's host");
    let inbox = execute(&reader, &call("run_b", &root, "codevalanche_read_inbox", "1", json!({}))).unwrap();
    assert_eq!(inbox["result"]["total"], 1, "{inbox}");
    assert_eq!(inbox["result"]["messages"][0]["runtimeDelivery"]["state"], "accepted");
    assert_eq!(inbox["result"]["messages"][0]["runtimeDelivery"]["runId"], "run_b");
    let codex = codex(Ok(inbox.clone()), "codevalanche_read_inbox");
    assert!(codex["contentItems"][0]["text"].as_str().unwrap().starts_with("<<<CODEVALANCHE_UNTRUSTED_DATA id="));

    // B was stopped with work waiting: the next message waits with it.
    runs.0.borrow_mut().insert("run_b".into(), run("run_b", &wid, &b, &root_text, "cancelled"));
    let snapshot = queue::read(&ctx, &manifest, &b).unwrap();
    let pause = json!({"kind":"pause","expectedGeneration":snapshot["queueGeneration"],"expectedSequence":snapshot["sequence"],"idempotencyKey":"pause-b"});
    queue::apply(&ctx, &manifest, &b, &pause, &owner).unwrap();
    let held = execute(&host, &call("run_a", &root, "codevalanche_send_message", "8", json!({"conversationId":b,"message":"Also bump the version."}))).unwrap();
    assert_eq!(held["result"]["delivery"], "paused", "{held}");
    assert_eq!(held["result"]["note"], "The recipient was stopped with messages still waiting; this one waits with them until the person resumes that conversation. Do not wait for its answer.");
    assert_eq!(queue::read(&ctx, &manifest, &b).unwrap()["rows"].as_array().unwrap().len(), 2);
    assert_eq!(lines(&b).len(), 2);

    // F04: the project is on pause: the sender is told that the message waits.
    owner.held.store(true, Ordering::SeqCst);
    let waits = execute(&host, &call("run_a", &root, "codevalanche_send_message", "9", json!({"conversationId":b,"message":"And the changelog."}))).unwrap();
    owner.held.store(false, Ordering::SeqCst);
    assert_eq!(waits["result"]["delivery"], "paused", "{waits}");
    assert_eq!(waits["result"]["note"], "The person paused this project or stopped the recipient; this message is kept and starts its turn only after they resume the project or put the recipient to work again. Do not wait for its answer.");

    // 1.1.19 (LOT2 0004, as Node): the binding is the host's own; another
    // root or conversation in it no longer takes the tools away. Switched off,
    // there is still no host.
    assert!(resolve(&enabled, &RunScope { workspace_root: temp.path().into(), ..scope(&a) }, "run_a", ports()).is_some());
    assert!(resolve(&enabled, &scope(&b), "run_a", ports()).is_some());
    assert!(resolve(&service::Enablement::default(), &scope(&a), "run_a", ports()).is_none());
}

#[test]
fn the_codex_request_id_is_the_peer_call_id() {
    assert_eq!(request_id(&json!(5)), "5");
    assert_eq!(request_id(&json!("req-1")), "req-1");
    assert_eq!(request_id(&Value::Null), "");
}

/// A project agent's `codevalanche_step_done` is answered by Missions, not the peer host:
/// a conversation with no steps from a coordinator is told so, as a plain answer.
#[test]
fn step_done_goes_to_missions_and_answers_plainly() {
    let root = std::env::temp_dir();
    let mut tick = call("run_x", &root, codevalanche_missions::steps::STEP_TOOL, "1", json!({"step": 1}));
    tick.workspace_id = "ws_none".into();
    tick.conversation_id = "cwc_none".into();
    let answer = step_done(&tick);
    assert_eq!(answer["ok"], false, "{answer}");
    assert!(answer["error"].as_str().is_some_and(|e| !e.is_empty()));
    assert_eq!(codex(Ok(answer), &tick.tool)["success"], false);
}

/// Agents that work together for days: what reached the recipient's queue no
/// longer counts as a message nobody has, so the 201st is sent like the first.
#[test]
fn agents_go_on_writing_to_each_other_after_two_hundred_messages() {
    let base = std::env::var_os("FN3_TEST_ROOT").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
    std::fs::create_dir_all(&base).unwrap();
    let temp = tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("workspaces"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-30T12:00:00.000Z".into(),
        authorization: None,
    };
    for dir in [&ctx.storage_root, &ctx.profile_dir, &ctx.home_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let manifest = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Peer capacity"})).unwrap()["workspace"].clone();
    let wid = manifest["id"].as_str().unwrap().to_owned();
    let root = ctx.root(&manifest).unwrap();
    let root_text = root.to_string_lossy().into_owned();
    let store = codevalanche_conversations::Context::new(ctx.clone());
    let create = |title: &str| {
        codevalanche_conversations::conversations::create(&store, &wid, &json!({"title":title})).unwrap()["id"].as_str().unwrap().to_owned()
    };
    let a = create("Lead");
    // Eight wakes a pair in ten minutes (the loop guard), so many colleagues.
    let others: Vec<String> = (0..27).map(|n| create(&format!("Agent {n}"))).collect();
    let runs = Runs(RefCell::new(HashMap::from([("run_a".to_owned(), run("run_a", &wid, &a, &root_text, "running"))])));
    let owner = Owner::default();
    let scope = |conversation: &str| RunScope {
        tenant_id: "local-dev".into(), actor_id: "local-user".into(), workspace_id: wid.clone(), workspace_root: root.clone(), conversation_id: conversation.into(),
    };
    let ports = || ShellPorts { projects: ctx.clone(), workspace_id: wid.clone(), runs: &runs, owner: &owner };
    let enabled = service::Enablement { messaging: true, workspace_ids: vec![] };
    let host = resolve(&enabled, &scope(&a), "run_a", ports()).unwrap();
    let send = |n: usize| {
        let arguments = json!({"conversationId":others[n / 8],"message":format!("Message {n}.")});
        execute(&host, &call("run_a", &root, "codevalanche_send_message", &format!("c{n}"), arguments)).unwrap()
    };
    for n in 0..210 {
        let sent = send(n);
        assert_eq!((sent["ok"].as_bool(), sent["result"]["delivery"].as_str()), (Some(true), Some("started")), "message {n}: {sent}");
        assert_eq!(sent["result"]["inbox"]["state"], "pending", "queued is not read: {sent}");
    }
    // The same call again is still the same message, once at its recipient.
    assert_eq!(send(209)["result"]["delivery"], "started", "it was queued, and the sender is not told otherwise");
    let rows = queue::read(&ctx, &manifest, &others[26]).unwrap()["rows"].as_array().unwrap().len();
    assert_eq!(rows, 2, "messages 208 and 209");
    // One that only the inbox has is read before the ones the queue has too.
    let guarded = (0..7).map(|n| {
        let arguments = json!({"conversationId":others[26],"message":format!("Later {n}.")});
        execute(&host, &call("run_a", &root, "codevalanche_send_message", &format!("later{n}"), arguments)).unwrap()
    }).last().unwrap();
    assert_eq!(guarded["result"]["delivery"], "stored", "{guarded}");
    runs.0.borrow_mut().insert("run_b".into(), run("run_b", &wid, &others[26], &root_text, "running"));
    let reader = resolve(&enabled, &scope(&others[26]), "run_b", ports()).unwrap();
    let inbox = || execute(&reader, &call("run_b", &root, "codevalanche_read_inbox", "1", json!({}))).unwrap()["result"]["messages"].clone();
    let page = inbox();
    assert_eq!(page.as_array().unwrap().len(), 9, "{page}");
    assert_eq!(page[0]["body"], "Later 5.");
    assert!(page.as_array().unwrap().iter().all(|m| m["runtimeDelivery"]["state"] == "accepted" && m["runtimeDelivery"]["via"] == "inbox"), "{page}");
}
