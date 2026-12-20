//! n10-NATIV 0001 (Maintainer, 15 Nov 2026): a Codex thread the app starts loads
//! its MCP servers exactly as Codex CLI does in a terminal. The app adds no
//! "ask" of its own to every server and refuses no thread over a server's
//! name; the approval policy of the mode the owner chose governs.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::actors::{
    self,
    codex::{CodexOperation, CodexRun, CodexStartup, ThreadAction},
};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

fn run(config: Value) -> (Option<String>, Vec<Value>) {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let log = temp.path().join("input.jsonl");
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_LOG".into(), log.to_str().unwrap().into());
    env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
    let actor = actors::codex::spawn(
        support::resources_with_environment(temp.path(), runner, sink, env),
        CodexRun {
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: ThreadAction::Start(json!({"cwd": temp.path(), "approvalPolicy": "never", "config": config})),
            turn: json!({"input":[{"type":"text","text":"fixture"}]}),
            startup: CodexStartup::default(),
            operation: CodexOperation::Turn,
            known_secrets: vec![],
            base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
            plugin: None,
        },
        4,
    );
    let done = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
    let frames = std::fs::read_to_string(log).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    (done.failure, frames)
}

/// Full access ("never" asks): the servers are passed as they are, no
/// `default_tools_approval_mode = "prompt"` is added.
#[test]
fn n10_nativ_codex_mcp_servers_follow_the_chosen_mode_not_an_app_ask() {
    let (failure, frames) = run(json!({"mcp_servers.github.enabled": true, "mcp_servers.github.command": "gh-mcp"}));
    assert_eq!(failure, None);
    let start = frames.iter().find(|f| f["method"] == "thread/start").expect("the thread starts");
    assert_eq!(start["params"]["config"]["mcp_servers.github.default_tools_approval_mode"], Value::Null, "no ask added: {start}");
    assert_eq!(start["params"]["config"]["mcp_servers.github.command"], "gh-mcp", "the server is loaded as configured");
    assert_eq!(start["params"]["approvalPolicy"], "never", "the mode is the owner's");
}

/// A server whose name Codex reads fine (a quoted, dotted name) no longer
/// stops the thread.
#[test]
fn n10_nativ_codex_thread_is_not_refused_over_an_mcp_server_name() {
    let (failure, frames) = run(json!({"mcp_servers.\"my.dotted\".command": "x"}));
    assert_eq!(failure, None, "the thread starts as in Codex CLI");
    assert!(frames.iter().any(|f| f["method"] == "turn/start"));
}
