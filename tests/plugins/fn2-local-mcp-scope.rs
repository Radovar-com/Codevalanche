// Real loopback, no provider process, private data or external requests.
fn local_check_request(s: &Services, c: &Context, id: &str, workspace: &str) -> Value {
    let v = s.snapshot(c, &registry::read(c).unwrap(), Some(workspace));
    let entry = v["registry"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == id)
        .unwrap();
    assert_eq!(text(&entry["localScope"]).len(), 64);
    json!({"action":"verify_local_mcp","entryId":id,"workspaceId":workspace,
        "endpoint":entry["localCheck"],"localScope":entry["localScope"],"confirmed":true})
}

#[test]
fn services_local_mcp_old_scope_cannot_check_or_enable_a_replacement() {
    let (_dir, c, s) = local_mcp_profile();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}/mcp", listener.local_addr().unwrap());
    let id = "mcp:claude-code:lab";
    let import = |url: &str| {
        std::fs::write(
            c.user_data.join("home/.claude.json"),
            json!({"mcpServers":{"lab":{"url":url}}}).to_string(),
        )
        .unwrap();
        assert_eq!(
            body(
                &s,
                &c,
                "POST",
                PLUGINS,
                json!({"action":"import","source":"claude-code"})
            )
            .0,
            200
        );
    };
    import(&endpoint);
    let req = local_check_request(&s, &c, id, "Atlas");
    let other = Services::new().with_authority(Arc::new(Native {
        folder: c.user_data.join("Beta"),
    }));
    assert_eq!(body(&other, &c, "POST", PLUGINS, req.clone()).0, 409);
    let mut switched = req.clone();
    switched["workspaceId"] = "Beta".into();
    assert_eq!(body(&s, &c, "POST", PLUGINS, switched).0, 409);
    let mut missing = req.clone();
    missing.as_object_mut().unwrap().remove("localScope");
    assert_eq!(body(&s, &c, "POST", PLUGINS, missing).0, 409);
    let original = registry::read(&c).unwrap();
    let mut doc = original.clone();
    let row = doc["entries"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|e| e["id"] == id)
        .unwrap();
    row["harnesses"] = json!(["claude-code"]);
    registry::write_locked(&c, &doc).unwrap();
    assert_eq!(body(&s, &c, "POST", PLUGINS, req.clone()).0, 409);
    registry::write_locked(&c, &original).unwrap();
    import(&endpoint);
    assert_eq!(body(&s, &c, "POST", PLUGINS, req.clone()).0, 409);
    let other_url = if endpoint.ends_with(":31100/mcp") {
        "http://127.0.0.1:31101/mcp"
    } else {
        "http://127.0.0.1:31100/mcp"
    };
    import(other_url);
    let mut toggle = json!({"action":"set_enabled","entryId":id,"enabled":true,"workspaceId":"Atlas",
        "scope":"workspace","localScope":req["localScope"]});
    assert_eq!(body(&s, &c, "POST", PLUGINS, toggle.clone()).0, 409);
    assert!(s
        .prepare_launch(&c, "claude-code", Some("Atlas"), None, None)
        .unwrap()["enabledEntryIds"]
        .as_array()
        .unwrap()
        .is_empty());
    let fresh = local_check_request(&s, &c, id, "Atlas");
    assert!(fresh["endpoint"].is_null());
    toggle["localScope"] = fresh["localScope"].clone();
    assert_eq!(body(&s, &c, "POST", PLUGINS, toggle).0, 200);
    assert_eq!(body(&s, &c, "POST", PLUGINS, req).0, 409);
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn services_local_mcp_stops_after_cancel_or_reimport_during_initialization() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    let (_dir, c, s) = local_mcp_profile();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    std::fs::write(
        c.user_data.join("home/.claude.json"),
        json!({"mcpServers":{"lab":{"url":url}}}).to_string(),
    )
    .unwrap();
    let import = || {
        assert_eq!(
            body(
                &s,
                &c,
                "POST",
                PLUGINS,
                json!({"action":"import","source":"claude-code"})
            )
            .0,
            200
        )
    };
    import();
    for reimport in [true, false] {
        let gone = Arc::new(AtomicBool::new(false));
        let req = Request::new(
            "POST",
            PLUGINS,
            local_check_request(&s, &c, "mcp:claude-code:lab", "Atlas"),
        );
        std::thread::scope(|threads| {
            let in_flight =
                threads.spawn(|| s.handle_for_client(&c, &req, Some(gone.clone())).unwrap());
            let deadline = Instant::now() + Duration::from_secs(8);
            let mut socket = loop {
                if let Ok((socket, _)) = listener.accept() {
                    break socket;
                }
                assert!(Instant::now() < deadline && !in_flight.is_finished());
                std::thread::sleep(Duration::from_millis(5));
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut size = 0;
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(len) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    size = len.trim().parse::<usize>().unwrap()
                }
            }
            let mut bytes = vec![0; size];
            reader.read_exact(&mut bytes).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes).unwrap()["method"],
                "initialize"
            );
            if reimport {
                import()
            } else {
                gone.store(true, Ordering::SeqCst)
            }
            let result=json!({"id":1,"jsonrpc":"2.0","result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}).to_string();
            let sent=write!(socket,"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",result.len(),result);
            if reimport {
                sent.unwrap()
            }
            drop(socket);
            let response = in_flight.join().unwrap();
            assert_eq!(response.status, 409);
            assert!(!String::from_utf8_lossy(&response.body).contains("toolCount"));
            assert_eq!(
                listener.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        });
    }
}
