//! Runtime-level regressions for two user-visible bugs:
//!
//! * "Full access asks for approvals": with a prepared native Full plan
//!   (Codex `:danger-full-access` / Claude `bypassPermissions`) the run must
//!   answer the harness's own permission requests and app tool approvals
//!   itself, even though the app admission policy starts at Ask. Before the
//!   fix every native request became an `approval.requested` card.
//! * "Agent in the box kills servers at end of turn": a dev server started in
//!   one turn must survive the turn and a later turn of the same conversation
//!   that needs a new harness (different launch configuration). Before the fix
//!   the later turn retired the previous physical owner, which closed its
//!   containment and killed the server. Conversation Stop still ends both.
use super::*;
use codevalanche_agent_runtime::runtime::tool_approvals::{waiting, ToolApprovalRequest, ToolDecision};
use std::{io::{Read, Write}, time::{Duration, Instant}};

struct Fixture {
    temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    release: std::sync::mpsc::SyncSender<bool>,
    replies: std::path::PathBuf,
    address: std::path::PathBuf,
}

fn fixture(protocol: &'static str, http: bool) -> Fixture {
    fixture_with(protocol, http, false)
}

/// `faithful`: the fixture CLI behaves as the real one on its full mode (it
/// asks nothing) and writes the arguments it was launched with.
fn fixture_with(protocol: &'static str, http: bool, faithful: bool) -> Fixture {
    let temp = native_support::temporary();
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let replies = temp.path().join("protocol-replies.jsonl");
    let address = temp.path().join("http-address.txt");
    let ordinary = Arc::new(Owners { log: Arc::new(Mutex::new(vec![])), root: project.clone() });
    let (runner, _captured, release) = native_support::runner();
    let mut environment = native_support::environment();
    environment.insert("FN3_FIXTURE_LOG".into(), replies.to_string_lossy().into_owned());
    environment.insert("FN3_FIXTURE_PENDING_CHUNKS".into(), "1".into());
    if faithful {
        environment.insert("FN3_FIXTURE_CLI_MODE_FAITHFUL".into(), "1".into());
        environment.insert("FN3_FIXTURE_ARGS".into(), temp.path().join("cli-args.txt").to_string_lossy().into_owned());
    }
    if http {
        environment.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address.to_string_lossy().into_owned());
    }
    let resources = native_support::resources_with_environment(&project, runner, Arc::new(native_support::Sink::default()), environment);
    let process = Arc::new(ProcessOwner {
        model: resources.model.clone(),
        runner: resources.runner.clone(),
        authority: resources.authority.clone(),
        protocol,
        transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    });
    let now = "2026-10-28T13:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let rt = NativeRuntime::new(
        store,
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
            quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
            ai: process.clone(),
            host: process.clone(),
            plans: process,
            actors: Arc::new(NativeActors),
            conversations: ordinary.clone(),
            queue: ordinary.clone(),
            effects: ordinary.clone(),
            artifacts: ordinary,
            receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                persistence: receipts::ReceiptStore::open(
                    temp.path(),
                    receipts::ReceiptKey::new("fixture-regression-receipt-secret-1234567890".into()).unwrap(),
                )
                .unwrap(),
            }),
        },
        Arc::new(RealClock),
    );
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "request_regression".into(),
        now: now.into(),
    };
    Fixture { temp, rt, ctx, release, replies, address }
}

fn start(f: &Fixture, conversation: &str, prompt: &str) -> String {
    let project = f.temp.path().join("project");
    let mut ctx = f.ctx.clone();
    ctx.request_id = format!("regression-{conversation}-{}", prompt.len());
    let run = f.rt.admit(&ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",project.display()),"conversationId":conversation},"goal":prompt})).unwrap().run_id;
    f.rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":prompt,"modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
    f.release.send(true).unwrap();
    f.rt.execute(&ctx, &run).unwrap();
    run
}

fn wait_for(what: &str, condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !condition() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn approval_events(f: &Fixture, run: &str) -> Vec<Value> {
    f.rt.store.read_run(run).unwrap().into_iter()
        .filter(|e| matches!(e["kind"].as_str(), Some("approval.requested" | "approval.batched" | "approval.granted")))
        .collect()
}

fn http_alive(address_file: &std::path::Path) -> Option<String> {
    let address = std::fs::read_to_string(address_file).ok()?;
    alive(&address).then_some(address)
}
fn alive(address: &str) -> bool {
    let Ok(address) = address.trim().parse::<std::net::SocketAddr>() else { return false };
    assert!(address.ip().is_loopback());
    let Ok(mut socket) = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)) else { return false };
    let _ = socket.set_read_timeout(Some(Duration::from_millis(500)));
    if socket.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").is_err() { return false }
    let mut response = String::new();
    socket.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}

/// Bug: "Full access asks for approvals".
#[test]
fn regression_full_access_never_requests_tool_approval() {
    for protocol in ["codex-full", "claude-full"] {
        // review #3 / Astra #6: as the real CLIs, Full reaches the CLI as its
        // own full mode and the CLI then asks nothing; the app adds no card.
        let f = fixture_with(protocol, false, true);
        let run = start(&f, "conversation_full", "Run a command in Full access");
        wait_for(&format!("{protocol}: Full run neither asked nor settled"), || {
            !approval_events(&f, &run).is_empty() || !f.rt.execution_status(&f.ctx, &run).unwrap().running
        });
        let asked = approval_events(&f, &run);
        if !asked.is_empty() { let _ = f.rt.cancel(&f.ctx, &run, "regression cleanup"); let _ = f.rt.revoke(&run); }
        assert!(asked.is_empty(), "{protocol}: Full access still asked for an approval: {asked:?}");
        assert_eq!(f.rt.state(&f.ctx, &run).unwrap().try_value().unwrap()["status"], "finished", "{protocol}");
        let replies = std::fs::read_to_string(&f.replies).unwrap();
        let frames: Vec<Value> = replies.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).collect();
        if protocol == "codex-full" {
            assert!(frames.iter().any(|f| f["method"] == "turn/start" && f["params"]["approvalPolicy"] == "never"),
                "{protocol}: Full reaches Codex as approvalPolicy never");
        } else {
            let args = std::fs::read_to_string(f.temp.path().join("cli-args.txt")).unwrap();
            assert!(args.contains("--permission-mode\nbypassPermissions"), "{protocol}: Full reaches Claude Code as Bypass: {args}");
        }
        assert!(!frames.iter().any(|f| f["id"] == "opaque-request/α" || f["response"]["request_id"] == "permission-fixture"),
            "{protocol}: the CLI asked nothing, so the app answered nothing");
        // App-owned tool approvals (computer use, database changes) on the
        // same retained Full run are allowed without a waiter or a card.
        // A regression would wait for a person; give up after a bound.
        let asked_at = Instant::now();
        let decision = f.rt.request_tool_approval(&f.ctx, ToolApprovalRequest {
            run_id: &run, approval_id: "full_app", scope: "remote.execute",
            native_request: json!({"method":"computer_use.app_access","permissionMode":"full","computerUse":{"application":"Notepad"}}),
        }, &|| asked_at.elapsed() > Duration::from_secs(3));
        assert!(matches!(decision, Ok(ToolDecision::AllowOnce)), "{protocol}: Full access asked for Computer Use on Notepad: {decision:?}");
        assert!(!waiting(&run, "full_app", "remote.execute"));
        assert!(approval_events(&f, &run).is_empty(), "{protocol}: Full access journaled an approval card");
        // n10-NATIV (RV1): a database change on Full is answered as the
        // agent's CLI would: no card, no wait.
        let asked_at = Instant::now();
        let decision = f.rt.request_tool_approval(&f.ctx, ToolApprovalRequest {
            run_id: &run, approval_id: "full_db", scope: "remote.execute",
            native_request: json!({"method":"supabase.change","permissionMode":"full"}),
        }, &|| asked_at.elapsed() > Duration::from_secs(3));
        assert!(matches!(decision, Ok(ToolDecision::AllowOnce)), "{protocol}: Full access asked for a Supabase change: {decision:?}");
        assert!(approval_events(&f, &run).is_empty(), "{protocol}: Full access journaled a card for the Supabase change");
        f.rt.cancel(&f.ctx, &run, "regression Stop").unwrap();
        f.rt.revoke(&run).unwrap();
    }
}

/// Control for the Full regression: the same fixture without a Full plan
/// really does raise a native approval, so the test above is not vacuous.
#[test]
fn regression_full_access_control_ask_mode_still_requests_approval() {
    for protocol in ["codex", "claude"] {
        let f = fixture(protocol, false);
        let run = start(&f, "conversation_ask", "Run a command in Ask mode");
        wait_for(&format!("{protocol}: Ask run did not request approval"), || {
            f.rt.store.read_run(&run).unwrap().iter().any(|e| e["kind"] == "approval.requested")
        });
        f.rt.cancel(&f.ctx, &run, "regression Stop").unwrap();
        f.rt.revoke(&run).unwrap();
    }
}

fn approve_and_settle(f: &Fixture, run: &str) {
    wait_for("run did not request its shell approval", || {
        f.rt.store.read_run(run).unwrap().iter().any(|e| e["kind"] == "approval.requested")
    });
    let approval = f.rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"] == "approval.requested").unwrap()["payload"].clone();
    f.rt.approve(&f.ctx, run, &json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
    wait_for("run did not settle", || !f.rt.execution_status(&f.ctx, run).unwrap().running);
    let status = f.rt.execution_status(&f.ctx, run).unwrap();
    assert!(status.publication_error.is_none(), "{status:?}");
    assert_eq!(f.rt.state(&f.ctx, run).unwrap().try_value().unwrap()["status"], "finished");
}

/// Bug: "Agent in the box kills servers at end of turn".
#[test]
fn regression_turn_end_keeps_workspace_servers_alive() {
    let f = fixture("claude", true);
    // Turn 1 starts a dev server (an ordinary child of the harness CLI).
    let first = start(&f, "conversation_dev", "Start the dev server");
    approve_and_settle(&f, &first);
    wait_for("turn 1 dev server never answered", || http_alive(&f.address).is_some());
    let server = std::fs::read_to_string(&f.address).unwrap();
    let began = Instant::now();
    while began.elapsed() < Duration::from_millis(750) {
        assert!(alive(&server), "end of turn 1 killed the dev server it started");
        std::thread::sleep(Duration::from_millis(50));
    }
    // Turn 2 of the same conversation needs a new harness process.
    let second = start(&f, "conversation_dev", &format!("Edit the page {}", super::SECOND_LAUNCH_CONFIGURATION));
    approve_and_settle(&f, &second);
    wait_for("turn 2 dev server never answered", || http_alive(&f.address).is_some_and(|a| a != server));
    let second_server = std::fs::read_to_string(&f.address).unwrap();
    let began = Instant::now();
    while began.elapsed() < Duration::from_millis(750) {
        assert!(alive(&server), "a later turn with a new launch configuration killed turn 1's dev server");
        assert!(alive(&second_server), "end of turn 2 killed its dev server");
        std::thread::sleep(Duration::from_millis(50));
    }
    // S4: Stop ends only the stopped turn's processes. Both servers start
    // with their CLI (before its turn), so they and the CLI live on (S4.5);
    // closing the agents ends them, scoped to the conversation.
    let outcome = f.rt.cancel_with_outcome(&f.ctx, &second, "user Stop").unwrap();
    assert!(outcome.answer_kept);
    let began = Instant::now();
    while began.elapsed() < Duration::from_secs(2) {
        assert!(alive(&second_server), "Stop ended turn 2's server, started with its CLI before the turn (S4.5)");
        assert!(alive(&server), "Stop of turn 2 ended turn 1's server (S4.5)");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(f.rt.execution_status(&f.ctx, &second).unwrap().retained, "Stop dropped the retained CLI (S4.1)");
    f.rt.revoke(&second).unwrap();
    wait_for("closing turn 2's agent left its dev server running", || !alive(&second_server));
    let _ = f.rt.revoke(&first);
    wait_for("closing turn 1's agent left its dev server running", || !alive(&server));
}
