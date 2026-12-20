fn connected_reply(t: &Transport, status: u16, v: Value) {
    t.responses.lock().unwrap().push(HttpResponse {
        status,
        headers: BTreeMap::new(),
        body: serde_json::to_vec(&v).unwrap(),
    });
}

#[test]
fn connections_github_verifies_account_repo_and_tools_before_saving() {
    let (_dir, c, t) = context();
    let s = Services::new();
    let input = json!({"action":"connect_github","secret":"fixture-secret-1234","repository":"team/project","workspaceId":"one"});
    connected_reply(&t, 200, json!({"login":"octo"}));
    connected_reply(
        &t,
        200,
        json!({"full_name":"Team/Project","permissions":{"push":false,"pull":true}}),
    );
    connected_reply(&t, 200, json!([{"name":"main"}]));
    connected_reply(
        &t,
        200,
        json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}}}}),
    );
    connected_reply(&t, 202, Value::Null);
    connected_reply(
        &t,
        200,
        json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"get_me"},{"name":"list_commits"}]}}),
    );
    connected_reply(&t, 200, json!({"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"private profile data"}]}}));
    let (status, v) = body(&s, &c, "POST", PLUGINS, input.clone());
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["verification"]["login"], "octo");
    assert_eq!(v["verification"]["push"], false);
    assert_eq!(v["verification"]["toolCount"], 2);
    assert_eq!(v["verification"]["tools"], json!(["get_me","list_commits"]));
    assert_eq!(v["verification"]["testedTool"],"get_me");
    assert!(!v.to_string().contains("private profile data"));
    let probe:Value = serde_json::from_slice(&t.requests.lock().unwrap()[6].body).unwrap();
    assert_eq!(probe["method"],"tools/call");
    assert_eq!(probe["params"],json!({"name":"get_me","arguments":{}}));
    assert!(!v.to_string().contains("fixture-secret"));
    let doc = registry::read(&c).unwrap();
    let entry = doc["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["catalogId"] == "github")
        .unwrap();
    assert!(registry::enabled(&doc, entry, Some("one")));
    assert!(!registry::enabled(&doc, entry, Some("two")));
    assert_eq!(
        entry["mcp"]["headers"]["Authorization"],
        "Bearer fixture-secret-1234"
    );
    for harness in ["codex", "claude-code"] {
        let plan = s
            .launch_plan(&c, harness, Some("one"), None, None, true)
            .unwrap();
        assert!(plan.to_string().contains("Bearer fixture-secret-1234"));
        for (project, private) in [("two", true), ("one", false)] {
            let plan = s
                .launch_plan(&c, harness, Some(project), None, None, private)
                .unwrap();
            assert!(!plan.to_string().contains("fixture-secret"));
        }
    }
    let mut bad = input.clone();
    bad["secret"] = "another-secret".into();
    connected_reply(&t, 401, json!({"message":"another-secret"}));
    let (status, e) = body(&s, &c, "POST", PLUGINS, bad);
    assert_ne!(status, 200);
    assert!(!e.to_string().contains("another-secret"));
    assert_eq!(registry::read(&c).unwrap(), doc);
    let mut invalid = input;
    invalid["repository"] = "../other?x".into();
    assert_eq!(body(&s, &c, "POST", PLUGINS, invalid).0, 400);
    let reqs = t.requests.lock().unwrap();
    assert_eq!(reqs.len(), 8);
    assert_eq!(reqs[1].url, "https://api.github.com/repos/team/project");
    assert_eq!(
        reqs[2].url,
        "https://api.github.com/repos/team/project/branches?per_page=1"
    );
    assert_eq!(reqs[3].url, "https://api.githubcopilot.com/mcp/");
    drop(reqs);
    let verify = json!({"action":"verify_github","repository":"team/project","workspaceId":"one"});
    connected_reply(&t, 200, json!({"login":"octo"}));
    connected_reply(
        &t,
        200,
        json!({"full_name":"team/project","permissions":{"push":true}}),
    );
    connected_reply(&t, 403, json!({"message":"scope denied"}));
    assert_eq!(body(&s, &c, "POST", PLUGINS, verify).0, 403);
    assert_eq!(registry::read(&c).unwrap(), doc);
}

#[test]
fn connections_figma_reads_only_selected_frame_and_scoped_comments() {
    let (_dir, c, t) = context();
    let s = Services::new();
    connected_reply(
        &t,
        200,
        json!({"nodes":{"23:1":{"document":{"name":"Checkout","type":"FRAME","absoluteBoundingBox":{"width":320,"height":480},"children":[{"name":"Title","type":"TEXT"}]}}}}),
    );
    connected_reply(
        &t,
        200,
        json!({"comments":[{"client_meta":{"node_id":"23:1"},"message":"Here","user":{"handle":"Ada"}},{"client_meta":{"node_id":"44:1"},"message":"Wrong frame"}]}),
    );
    connected_reply(
        &t,
        200,
        json!({"images":{"23:1":"https://other.invalid/private"}}),
    );
    let input = json!({"action":"read_figma_frame","fileKey":"fileABC","nodeId":"23:1","secret":"figma-test-private"});
    connected_reply(&t, 200, json!({"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"private profile data"}]}}));
    let (status, v) = body(&s, &c, "POST", PLUGINS, input.clone());
    assert_eq!(status, 200, "{v}");
    assert_eq!(v["frame"]["name"], "Checkout");
    assert_eq!(v["frame"]["comments"][0]["message"], "Here");
    assert!(!v.to_string().contains("Wrong frame"));
    assert!(!v.to_string().contains("figma-test-private"));
    assert!(v["frame"]["image"].is_null());
    let mut bad = input;
    bad["fileKey"] = "other/path".into();
    assert_eq!(body(&s, &c, "POST", PLUGINS, bad).0, 400);
    let requests = t.requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert!(requests
        .iter()
        .all(|r| r.url.starts_with("https://api.figma.com/v1/")));
}

#[test]
fn connections_claude_reads_plugins_from_the_selected_home() {
    let (dir, mut c, _) = context();
    let named = dir.path().join("selected");
    let plugin = dir.path().join("plugin");
    std::fs::create_dir_all(named.join("plugins")).unwrap();
    std::fs::create_dir_all(&plugin).unwrap();
    std::fs::write(
        named.join("plugins/installed_plugins.json"),
        json!({"plugins":{"doc@market":[{"installPath":plugin}]}}).to_string(),
    )
    .unwrap();
    std::fs::write(
        named.join("settings.json"),
        r#"{"enabledPlugins":{"doc@market":true}}"#,
    )
    .unwrap();
    c.env
        .insert("CLAUDE_CONFIG_DIR".into(), named.display().to_string());
    c.env
        .insert("USERPROFILE".into(), dir.path().display().to_string());
    let r = import::read(&c, "claude-code", None);
    assert!(r
        .entries
        .iter()
        .any(|e| e["id"] == "skill:claude-code:doc@market" && e["enabled"] == true));
}

#[test]
fn connections_google_desktop_pkce_read_only_and_checked_before_use() {
    use std::{
        io::{Read, Write},
        net::TcpStream,
    };
    for (id, scope) in [
        ("gmail", "gmail.readonly"),
        ("google-drive", "drive.readonly"),
    ] {
        let (_dir, c, t) = context();
        let s = Services::new();
        let (_, snap) = body(&s, &c, "GET", PLUGINS, Value::Null);
        let row = snap["catalog"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id)
            .unwrap();
        assert_eq!(row["connect"]["state"], "available");
        let bad = json!({"action":"connect","connectorId":id,"googleClientId":"evil","googleClientSecret":"fixture-private"});
        assert_ne!(body(&s, &c, "POST", CONNECTORS, bad).0, 200);
        connected_reply(
            &t,
            200,
            json!({"access_token":"access_only","refresh_token":"refresh_only","token_type":"Bearer","expires_in":3600}),
        );
        connected_reply(
            &t,
            200,
            json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}),
        );
        connected_reply(&t, 202, Value::Null);
        connected_reply(
            &t,
            200,
            json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_files"}]}}),
        );
        let input = json!({"action":"connect","connectorId":id,"googleClientId":"123-abc.apps.googleusercontent.com","googleClientSecret":"fixture-private"});
        let (status, begun) = body(&s, &c, "POST", CONNECTORS, input);
        assert_eq!(status, 200, "{begun}");
        assert!(!begun.to_string().contains("fixture-private"));
        let auth = url::Url::parse(text(&begun["authorizationUrl"])).unwrap();
        assert_eq!(auth.host_str(), Some("accounts.google.com"));
        let params = auth.query_pairs().into_owned().collect::<BTreeMap<_, _>>();
        assert_eq!(
            params["scope"],
            format!("https://www.googleapis.com/auth/{scope}")
        );
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["access_type"], "offline");
        assert!(!params.contains_key("resource"));
        let redirect = url::Url::parse(&params["redirect_uri"]).unwrap();
        let address = format!("127.0.0.1:{}", redirect.port().unwrap());
        let mut socket = TcpStream::connect(&address).unwrap();
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(8)))
            .unwrap();
        write!(socket,"GET /callback?state={}&code=once HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n",params["state"]).unwrap();
        let mut bytes = String::new();
        socket.read_to_string(&mut bytes).unwrap();
        assert!(bytes.contains("200"), "{bytes}");
        assert_eq!(s.access_token(&c, id).unwrap(), "access_only");
        let reqs = t.requests.lock().unwrap();
        assert_eq!(reqs[0].url, "https://oauth2.googleapis.com/token");
        assert!(String::from_utf8_lossy(&reqs[0].body).contains("client_secret=fixture-private"));
        assert_eq!(reqs[1].url, row["installUrl"].as_str().unwrap());
        drop(reqs);
        let (_, snap) = body(&s, &c, "GET", PLUGINS, Value::Null);
        for value in ["fixture-private", "access_only", "refresh_only"] {
            assert!(!snap.to_string().contains(value));
        }
        let plan = s.prepare_launch(&c, "codex", None, None, None).unwrap();
        assert!(plan.to_string().contains("Bearer access_only"));
    }
}

#[test]
fn connections_figma_partial_read_keeps_image_request_anonymous() {
    let (_dir, c, t) = context();
    let s = Services::new();
    connected_reply(
        &t,
        200,
        json!({"nodes":{"4:5":{"document":{"name":"Sign in"}}}}),
    );
    connected_reply(&t, 403, Value::Null);
    connected_reply(
        &t,
        200,
        json!({"images":{"4:5":"https://figma-alpha-api.s3.us-west-2.amazonaws.com/render"}}),
    );
    t.responses.lock().unwrap().push(HttpResponse {
        status: 200,
        headers: BTreeMap::new(),
        body: b"\x89PNG\r\n\x1a\n".to_vec(),
    });
    let (status, v) = body(
        &s,
        &c,
        "POST",
        PLUGINS,
        json!({"action":"read_figma_frame","fileKey":"fileABC","nodeId":"4:5","secret":"fixture-token"}),
    );
    assert_eq!(status, 200);
    assert!(v["frame"]["comments"].is_null());
    assert!(text(&v["frame"]["image"]).starts_with("data:image/png;base64,"));
    let reqs = t.requests.lock().unwrap();
    assert!(reqs[3].headers.is_empty());
    assert_eq!(reqs[0].headers["X-Figma-Token"], "fixture-token");
}

#[test]
fn connections_mcp_event_stream_and_session_id_are_scoped() {
    let (_dir, c, t) = context();
    t.responses.lock().unwrap().push(HttpResponse {
        status: 200,
        headers: BTreeMap::from([("mcp-session-id".into(), "check".into())]),
        body: br#"event: message
data: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}

"#
        .to_vec(),
    });
    connected_reply(&t, 202, Value::Null);
    connected_reply(
        &t,
        200,
        json!({"id":2,"jsonrpc":"2.0","result":{"tools":[]}}),
    );
    assert_eq!(
        verified::tools(&c, "https://api.githubcopilot.com/mcp/", "Bearer secret"),
        Err(403)
    );
    assert_eq!(
        t.requests.lock().unwrap()[2].headers["Mcp-Session-Id"],
        "check"
    );
}

#[test]
fn connections_git_sign_in_uses_only_the_installed_manager_and_returns_no_output() {
    let (dir, mut c, _) = context();
    let exe = dir.path().join(if cfg!(windows) {
        "gcm_fixture.exe"
    } else {
        "gcm_fixture"
    });
    let file = dir.path().join("gcm_fixture.rs");
    std::fs::write(&file,r#"
        fn main(){
            assert_eq!(std::env::args().skip(1).collect::<Vec<_>>(),["github","login","--browser"]);
            assert!(std::env::var_os("GH_TOKEN").is_none());
            println!("private sign-in information");
            if std::env::current_exe().unwrap().parent().unwrap().join("fail").exists(){std::process::exit(1);}
        }
    "#).unwrap();
    let output = std::process::Command::new("rustc")
        .arg(&file)
        .arg("-o")
        .arg(&exe)
        .output()
        .unwrap();
    assert!(output.status.success());
    c.env
        .insert("FN2_TEST_GIT_MANAGER".into(), exe.display().to_string());
    let s = Services::new();
    let (_, snap) = body(&s, &c, "GET", PLUGINS, Value::Null);
    assert_eq!(snap["gitSignInAvailable"], true);
    let req = json!({"action":"sign_in_git","workspaceId":"one"});
    let (status, result) = body(&s, &c, "POST", PLUGINS, req.clone());
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["gitSignedIn"], true);
    assert!(!result.to_string().contains("private sign-in"));
    std::fs::write(dir.path().join("fail"), "").unwrap();
    assert_ne!(body(&s, &c, "POST", PLUGINS, req).0, 200);
    assert_eq!(
        body(
            &s,
            &c,
            "POST",
            PLUGINS,
            json!({"action":"sign_in_git","url":"other"})
        )
        .0,
        400
    );
}

#[test]
fn connections_recheck_uses_fixed_definition_and_never_uses_a_request_url() {
    let (_dir, c, t) = context();
    let s = Services::new();
    let mut record = supabase_record();
    record["connectorId"] = "lovable".into();
    record["entryId"] = "mcp:catalog:lovable".into();
    record["resourceUrl"] = "https://mcp.lovable.dev".into();
    record["resource"] = "https://mcp.lovable.dev".into();
    s.store_connector(&c, "lovable", record).unwrap();
    let req = json!({"action":"verify","connectorId":"lovable"});
    connected_reply(
        &t,
        200,
        json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}),
    );
    connected_reply(&t, 202, Value::Null);
    connected_reply(
        &t,
        200,
        json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_projects"}],"nextCursor":"page2"}}),
    );
    connected_reply(&t, 200, json!({"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"list_projects"},{"name":"search_projects"},{"name":"bad name"}]}}));
    let (status, result) = body(&s, &c, "POST", CONNECTORS, req.clone());
    assert_eq!(status, 200, "{result}");
    assert_eq!(result, json!({"ok":true,"toolCount":2,"tools":["list_projects","search_projects"]}));
    connected_reply(&t, 401, json!({"error":"private"}));
    assert_ne!(body(&s, &c, "POST", CONNECTORS, req).0, 200);
    let requests = t.requests.lock().unwrap();
    assert_eq!(requests.len(), 5);
    assert_eq!(serde_json::from_slice::<Value>(&requests[3].body).unwrap()["params"]["cursor"],"page2");
    assert!(requests.iter().all(|r| r.url == "https://mcp.lovable.dev"));
}

#[test]
fn connections_never_save_a_failing_identity_probe_or_repeat_a_cursor() {
    for repeat in [false, true] {
        let (_dir,c,t) = context();
        let s = Services::new();
        let doc = registry::read(&c).unwrap();
        connected_reply(&t, 200, json!({"login":"octo"}));
        connected_reply(&t, 200, json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}));
        connected_reply(&t, 202, Value::Null);
        let mut page=json!({"tools":[{"name":"get_me"}]});
        if repeat { page["nextCursor"]="same".into(); }
        connected_reply(&t, 200, json!({"jsonrpc":"2.0","id":2,"result":page}));
        let last=if repeat { page } else { json!({"isError":true,"content":[{"type":"text","text":"private-error"}]}) };
        connected_reply(&t, 200, json!({"jsonrpc":"2.0","id":3,"result":last}));
        let (status,response)=body(&s,&c,"POST",PLUGINS,json!({"action":"connect_github","secret":"synthetic-key"}));
        assert_eq!(status, if repeat {502} else {403});
        assert!(!response.to_string().contains("private-error"));
        assert_eq!(registry::read(&c).unwrap(),doc);
        assert_eq!(t.requests.lock().unwrap().len(),5);
    }
}
