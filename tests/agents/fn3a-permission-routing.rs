use super::*;
#[test]
fn held_call_keeps_the_captured_run_when_parked_immediately_after_routing() {
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let options = || {
        RunOptions::new(root.path(), std::env::current_exe().unwrap(), "route")
            .enable("CODEVALANCHE_PEER_TOOLS_ENABLED")
    };
    let first = host
        .prepare(options(), Arc::new(|_, _| Ok(json!({"content":[]}))))
        .unwrap();
    let next = host
        .prepare(
            options(),
            Arc::new(|_, _| Ok(json!({"content":[{"type":"text","text":"captured"}]}))),
        )
        .unwrap();
    let lease = first.lease();
    first.cleanup().unwrap();
    for _ in 0..20 {
        lease.hold();
        let url = host.url().to_owned();
        let token = first.token().to_owned();
        let waiting = std::thread::spawn(move || {
            crate::post(
                &url,
                &token,
                &json!({"kind":"peer","tool":"codevalanche_list_tasks","callId":"held"}),
            )
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while lease.route.state.lock().unwrap().held.is_empty() {
            assert!(
                !waiting.is_finished(),
                "request ended before entering the held queue"
            );
            assert!(
                std::time::Instant::now() < deadline,
                "request never entered the held queue"
            );
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        lease.route(Some(&next));
        lease.route(None);
        assert_eq!(
            waiting.join().unwrap().unwrap()["content"][0]["text"],
            "captured"
        );
    }
    next.cleanup().unwrap();
    lease.release();
}
/// A tool the model is offered but the host does not know fails only in a real
/// run (codevalanche_react, 23 Dec 2026), so every catalog tool is called here.
#[test]
fn every_offered_tool_reaches_the_run_that_offered_it() {
    let extras = ["CODEVALANCHE_BROWSER_SCREENSHOT_ENABLED", "CODEVALANCHE_VERCEL_PUBLISH_ENABLED", "CODEVALANCHE_MONITOR_TOOLS_ENABLED", "CODEVALANCHE_TASK_SUGGESTIONS_ENABLED"];
    let flags: Vec<&str> = crate::GROUPS.iter().map(|(_, _, flag)| *flag).chain(extras).collect();
    let env = flags.iter().map(|flag| (flag.to_string(), "1".to_string())).collect();
    let session = crate::BridgeSession::new(&env);
    let catalog: Value = serde_json::from_str(include_str!("../../desktop/native/rust/codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let known: usize = catalog.as_object().unwrap().values().filter_map(Value::as_array).map(Vec::len).sum();
    assert_eq!(session.offered.len(), known, "a catalog group is offered by no flag");

    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let options = flags.iter().fold(RunOptions::new(root.path(), std::env::current_exe().unwrap(), "all"), |options, flag| options.enable(flag));
    let run = host.prepare(options, Arc::new(|body, _| Ok(json!({"reached":body["tool"]})))).unwrap();
    for (kind, tool) in &session.offered {
        let answer = crate::post(host.url(), run.token(), &json!({"kind":kind,"tool":tool["name"],"callId":"call","arguments":{}}));
        assert_eq!(answer.unwrap()["reached"], tool["name"], "{kind}");
    }
    run.cleanup().unwrap();
}
