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
