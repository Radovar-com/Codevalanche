include!("fn2-local-mcp-scope.rs");

// Real registry, projection and loopback transport. No agent, login or external endpoint.
fn local_mcp_profile() -> (tempfile::TempDir, Context, Services) {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    std::fs::create_dir_all(home.join(".codex")).unwrap();
    let ctx = Context::new(
        dir.path().to_owned(),
        BTreeMap::from([("USERPROFILE".into(), home.to_string_lossy().into_owned())]),
        1_800_000_000_000,
        Arc::new(crate::transport::NativeTransport::new().unwrap()),
        Arc::new(Custody),
    )
    .unwrap();
    let s = Services::new().with_authority(Arc::new(Native {
        folder: dir.path().join("Atlas"),
    }));
    (dir, ctx, s)
}

#[test]
fn services_local_mcp_private_inputs_never_reach_settings() {
    let (_dir, c, s) = local_mcp_profile();
    let home = c.user_data.join("home");
    std::fs::write(home.join(".claude.json"),json!({"mcpServers":{
        "private":{"url":"http://127.0.0.1:12345/mcp/URL_SECRET?key=QUERY_SECRET","headers":{"Authorization":"HEADER_SECRET"}},
        "stdio":{"command":"lab","args":["ARG_SECRET"],"env":{"X":"ENV_SECRET"}}
    }}).to_string()).unwrap();
    let (status, v) = body(
        &s,
        &c,
        "POST",
        PLUGINS,
        json!({"action":"import","source":"claude-code"}),
    );
    assert_eq!(status, 200);
    assert!(!v.to_string().contains("_SECRET"));
    let plan = s
        .prepare_launch(&c, "claude-code", None, None, None)
        .unwrap();
    for marker in [
        "URL_SECRET",
        "QUERY_SECRET",
        "HEADER_SECRET",
        "ENV_SECRET",
        "ARG_SECRET",
    ] {
        assert!(plan.to_string().contains(marker));
    }
}

#[test]
fn services_local_mcp_import_verify_disable_reopen_undo() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;
    let (_dir, c, s) = local_mcp_profile();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/mcp", listener.local_addr().unwrap());
    let home = c.user_data.join("home");
    let claude = json!({"mcpServers":{"lab":{"url":endpoint}}}).to_string();
    let codex = format!("[mcp_servers.lab]\nurl=\"{endpoint}\"\n");
    std::fs::write(home.join(".claude.json"), &claude).unwrap();
    std::fs::write(home.join(".codex/config.toml"), &codex).unwrap();
    for _ in 0..2 {
        let (status, v) = body(
            &s,
            &c,
            "POST",
            PLUGINS,
            json!({"action":"import","source":"all","workspaceId":"A"}),
        );
        assert_eq!(status, 200);
        assert_eq!(v["registry"]["entries"].as_array().unwrap().len(), 4);
        for agent in ["claudeCode", "codex"] {
            assert_eq!(
                v["launch"][agent]["enabledEntryIds"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
        }
    }
    let id = "mcp:claude-code:lab";
    let mut check = local_check_request(&s, &c, id, "A");
    assert_eq!(check["endpoint"], endpoint);
    check.as_object_mut().unwrap().remove("confirmed");
    let (status, _) = body(&s, &c, "POST", PLUGINS, check.clone());
    assert_eq!(status, 409);
    check["confirmed"] = true.into();
    listener.set_nonblocking(true).unwrap();
    assert!(listener.accept().is_err());
    let server = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        for (i, expected) in ["initialize", "notifications/initialized", "tools/list"]
            .iter()
            .enumerate()
        {
            let mut socket = loop {
                if let Ok((socket, _)) = listener.accept() {
                    break socket;
                }
                assert!(std::time::Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut input = BufReader::new(&socket);
            let mut len = 0;
            let mut session = false;
            loop {
                let mut line = String::new();
                assert!(input.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                let line = line.to_ascii_lowercase();
                assert!(!line.starts_with("authorization:") && !line.starts_with("cookie:"));
                if let Some(size) = line.strip_prefix("content-length:") {
                    len = size.trim().parse::<usize>().unwrap();
                }
                if line.starts_with("mcp-session-id:") {
                    session = line.contains("session_secret");
                }
            }
            assert_eq!(session, i > 0);
            let mut bytes = vec![0; len];
            input.read_exact(&mut bytes).unwrap();
            let req: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(req["method"], *expected);
            let response=match i{
                0=>json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}).to_string(),
                1=>String::new(),
                _=>json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"read_notes","description":"DESC_SECRET"},{"name":"read_notes"},{"name":"bad name"}]}}).to_string()
            };
            write!(socket,"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nMcp-Session-Id: SESSION_SECRET\r\nContent-Length: {}\r\n\r\n{}",response.len(),response).unwrap();
        }
    });
    let (status, receipt) = body(&s, &c, "POST", PLUGINS, check.clone());
    assert_eq!(status, 200);
    server.join().unwrap();
    assert_eq!(receipt["tools"], json!(["read_notes"]));
    assert_eq!(receipt["toolCount"], 1);
    assert!(!receipt.to_string().contains("_SECRET"));
    assert_eq!(body(&s, &c, "POST", PLUGINS, check.clone()).0, 502);
    for provider in ["codex", "claude-code"] {
        let id = format!("mcp:{provider}:lab");
        let project = |workspace: &str| {
            s.prepare_launch(&c, provider, Some(workspace), None, None)
                .unwrap()
        };
        assert_eq!(project("A")["enabledEntryIds"], json!([id]));
        assert_eq!(body(&s,&c,"POST",PLUGINS,json!({"action":"set_enabled","entryId":id,"scope":"workspace","workspaceId":"A","enabled":false})).0,200);
        let reopened = Services::new().with_authority(Arc::new(Native {
            folder: c.user_data.join("Atlas"),
        }));
        assert_eq!(
            reopened
                .prepare_launch(&c, provider, Some("A"), None, None)
                .unwrap()["enabledEntryIds"],
            json!([])
        );
        assert_eq!(project("B")["enabledEntryIds"], json!([id]));
        check["entryId"] = id.into();
        assert_eq!(body(&reopened, &c, "POST", PLUGINS, check.clone()).0, 409);
    }
    let (status, v) = body(&s, &c, "POST", PLUGINS, json!({"action":"undo_import"}));
    assert_eq!(status, 200);
    assert_eq!(v["undoneImport"]["removed"], 2);
    assert_eq!(v["registry"]["claudeMcpAuthority"], false);
    assert_eq!(body(&s, &c, "POST", PLUGINS, check).0, 409);
    assert_eq!(
        std::fs::read_to_string(home.join(".claude.json")).unwrap(),
        claude
    );
    assert_eq!(
        std::fs::read_to_string(home.join(".codex/config.toml")).unwrap(),
        codex
    );
}

#[test]
fn services_local_mcp_identical_imports_have_one_owner_each() {
    let (_dir, c, s) = local_mcp_profile();
    let home = c.user_data.join("home");
    std::fs::write(
        home.join(".claude.json"),
        r#"{"mcpServers":{"lab":{"url":"http://127.0.0.1:31099/mcp"}}}"#,
    )
    .unwrap();
    std::fs::write(
        home.join(".codex/config.toml"),
        "[mcp_servers.lab]\nurl=\"http://127.0.0.1:31099/mcp\"\n",
    )
    .unwrap();
    assert_eq!(
        body(
            &s,
            &c,
            "POST",
            PLUGINS,
            json!({"action":"import","source":"all"})
        )
        .0,
        200
    );
    for provider in ["codex", "claude-code"] {
        let plan = s
            .prepare_launch(&c, provider, Some("A"), None, None)
            .unwrap();
        assert_eq!(
            plan["enabledEntryIds"],
            json!([format!("mcp:{provider}:lab")])
        );
    }
}

#[test]
fn services_local_mcp_keeps_distinct_servers_with_the_same_key() {
    let (_dir, c, s) = local_mcp_profile();
    let home = c.user_data.join("home");
    std::fs::write(
        home.join(".claude.json"),
        r#"{"mcpServers":{"lab":{"url":"http://127.0.0.1:31099/mcp"}}}"#,
    )
    .unwrap();
    std::fs::write(
        home.join(".codex/config.toml"),
        r#"[mcp_servers.lab]
url="http://127.0.0.1:31100/mcp"
"#,
    )
    .unwrap();
    assert_eq!(
        body(
            &s,
            &c,
            "POST",
            PLUGINS,
            json!({"action":"import","source":"all"})
        )
        .0,
        200
    );
    for provider in ["codex", "claude-code"] {
        let plan = s
            .prepare_launch(&c, provider, Some("A"), None, None)
            .unwrap();
        assert_eq!(plan["enabledEntryIds"].as_array().unwrap().len(), 2);
        for port in ["31099", "31100"] {
            assert!(plan.to_string().contains(port));
        }
    }
}

#[test]
fn services_local_mcp_reimport_preserves_choices_only_for_unchanged_definitions() {
    let (_dir, c, s) = local_mcp_profile();
    let path = c.user_data.join("home/.claude.json");
    let import = |port: u16| {
        let config = json!({"mcpServers":{
            "web":{"url":format!("http://127.0.0.1:{port}/mcp")},
            "stdio":{"command":"lab","args":["private"]}
        }});
        std::fs::write(&path, config.to_string()).unwrap();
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
    let active = |ws: &str| {
        s.prepare_launch(&c, "claude-code", Some(ws), None, None)
            .unwrap()["enabledEntryIds"]
            .clone()
    };
    import(31099);
    assert_eq!(body(&s,&c,"POST",PLUGINS,json!({"action":"set_enabled","entryId":"mcp:claude-code:web","scope":"workspace","workspaceId":"A","enabled":false})).0,200);
    import(31099);
    assert_eq!(active("A"), json!(["mcp:claude-code:stdio"]));
    assert_eq!(active("B").as_array().unwrap().len(), 2);
    import(31100);
    for workspace in ["A", "B"] {
        assert_eq!(active(workspace), json!(["mcp:claude-code:stdio"]));
    }
}

#[test]
fn services_local_mcp_only_admits_exact_loopback_http_addresses() {
    let mut entry = json!({"kind":"mcp","origin":"codex","mcp":{"type":"http","headers":{}}});
    for url in [
        "http://[::1]:6250/mcp",
        "http://localhost:6250/mcp",
        "http://127.0.0.1:6250/mcp",
    ] {
        entry["mcp"]["url"] = url.into();
        assert_eq!(local_mcp::endpoint(&entry), Some(url));
    }
    for url in [
        "http://localhost.example:6250/mcp",
        "http://localhost:80/mcp",
        "http://token@localhost:6250/mcp",
        "http://127.1:6250/mcp",
        "https://localhost:6250/mcp",
        "http://127.0.0.1:6250/mcp?token=private",
        "http://127.0.0.1:6250/mcp#fragment",
    ] {
        entry["mcp"]["url"] = url.into();
        assert_eq!(local_mcp::endpoint(&entry), None);
    }
}

#[test]
fn services_local_mcp_rejects_untrusted_scope_credentials_commands_and_changed_endpoints() {
    let (_dir, c, s) = local_mcp_profile();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let root = c.user_data.join("Atlas").to_string_lossy().into_owned();
    let home = c.user_data.join("home");
    let input = json!({"projects":{(root):{"mcpServers":{"inside":{"url":url}}},
    "D:/Other":{"mcpServers":{"outside":{"url":url}}}},
    "mcpServers":{
        "command":{"command":"forbidden","args":["NEVER_RUN"]},
        "headers":{"url":url,"headers":{"Authorization":"NEVER_SEND"}},
        "query":{"url":format!("{url}?key=NEVER_SEND")}
    }});
    std::fs::write(home.join(".claude.json"), input.to_string()).unwrap();
    let (status, v) = body(
        &s,
        &c,
        "POST",
        PLUGINS,
        json!({"action":"import","source":"claude-code","workspaceId":"A"}),
    );
    assert_eq!(status, 200);
    let rows = v["registry"]["entries"].as_array().unwrap();
    let row = |name: &str| rows.iter().find(|e| e["name"] == name).unwrap();
    assert_eq!(row("inside")["projectInScope"], true);
    assert_eq!(row("outside")["projectInScope"], false);
    assert_eq!(row("inside")["localCheck"], url);
    let request = |name: &str| json!({"action":"verify_local_mcp","entryId":row(name)["id"],"workspaceId":"A","endpoint":url,"localScope":row("inside")["localScope"],"confirmed":true});
    for name in ["outside", "headers", "command", "query"] {
        assert!(row(name)["localCheck"].is_null());
        assert_eq!(body(&s, &c, "POST", PLUGINS, request(name)).0, 409);
    }
    assert_eq!(
        body(&Services::new(), &c, "POST", PLUGINS, request("inside")).0,
        409
    );
    let mut stale = request("inside");
    stale["endpoint"] = format!("{url}/other").into();
    assert_eq!(body(&s, &c, "POST", PLUGINS, stale).0, 409);
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

// Opt in with --include-ignored services_local_mcp. Chromium is not a dependency of the Rust unit suite.
#[test]
#[ignore = "Requires local Playwright Chromium and Node 24"]
fn services_local_mcp_browser_to_native() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let (_dir, c, s) = local_mcp_profile();
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .unwrap();
    let mut browser = Command::new("node")
        .current_dir(repo)
        .env("USERPROFILE", c.user_data.join("home"))
        .env("HOME", c.user_data.join("home"))
        .arg("tests/plugins/local-mcp-settings.mts")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut out = browser.stdin.take().unwrap();
    let mut lines = BufReader::new(browser.stdout.take().unwrap()).lines();
    let port = lines.next().unwrap().unwrap().parse::<u16>().unwrap();
    let endpoint = format!("http://127.0.0.1:{port}/mcp");
    let home = c.user_data.join("home");
    std::fs::write(
        home.join(".claude.json"),
        json!({"mcpServers":{"lab":{"url":endpoint}}}).to_string(),
    )
    .unwrap();
    std::fs::write(
        home.join(".codex/config.toml"),
        format!("[mcp_servers.lab]\nurl=\"{endpoint}\"\n"),
    )
    .unwrap();
    for line in lines {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let mut req = Request::new(
            if message.is_null() { "GET" } else { "POST" },
            PLUGINS,
            message,
        );
        if req.method == "GET" {
            req.query.insert("workspaceId".into(), "Atlas".into());
        }
        let res = s.handle(&c, &req).unwrap();
        let payload: Value = serde_json::from_slice(&res.body).unwrap();
        writeln!(out, "{}", json!({"status":res.status,"json":payload})).unwrap();
    }
    assert!(browser.wait().unwrap().success());
}
