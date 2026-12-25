//! The connections route's HTTP shape over the setup lifecycle
//! (`acp_setup`, replayed against Node in the agent runtime's tests).
use super::*;

fn route(profile: Option<&Path>) -> AcpConnectionsRoute {
    AcpConnectionsRoute::new(
        profile.map(|p| p.to_string_lossy().into_owned()),
        Box::new(|| None),
        BTreeMap::new(),
    )
}
fn call(
    route: &AcpConnectionsRoute,
    method: Method,
    accept: Option<&str>,
    body: &Value,
) -> (u16, Value, ExtensionResponse) {
    let answer = route.handle(&method, accept, body.to_string().as_bytes());
    let parsed = serde_json::from_slice(
        answer
            .body
            .split(|b| *b == b'\n')
            .next()
            .unwrap_or_default(),
    )
    .unwrap_or(Value::Null);
    (answer.status, parsed, answer)
}
fn manual(command: &str) -> Value {
    json!({"requestId":"00000000-0000-4000-9000-000000000001","kind":"manual","agentId":"mine","label":"Mine","command":command,"args":[],"environment":{}})
}

#[test]
fn get_answers_the_setup_offers_without_touching_anything() {
    let (status, body, answer) = call(&route(None), Method::GET, None, &Value::Null);
    assert_eq!(status, 200);
    assert_eq!(body["ok"], true);
    // Every dedicated pin is Windows x64 only.
    // (Pi is offered only where the person's own install is; this environment has none.)
    let expected: &[&str] = if platform() == "win32" && arch() == "x64" {
        &["grok-build", "opencode", "kimi-code", "antigravity"]
    } else {
        &[]
    };
    let offered: Vec<&str> = body["agents"].as_array().unwrap().iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(offered, expected);
    if let Some(antigravity) = body["agents"].as_array().unwrap().iter().find(|a| a["id"] == "antigravity") {
        assert_eq!((antigravity["label"].as_str(), antigravity["version"].as_str()), (Some("Antigravity"), Some("1.5.13")));
    }
    assert!(answer
        .headers
        .iter()
        .any(|(k, v)| k == "cache-control" && v == "no-store"));
}

#[test]
fn a_body_or_profile_that_is_not_usable_is_refused_under_nodes_codes() {
    let temp = tempfile::tempdir().unwrap();
    let ready = route(Some(temp.path()));
    let malformed = ready.handle(&Method::POST, None, b"{not json");
    assert_eq!(
        (
            malformed.status,
            serde_json::from_slice::<Value>(&malformed.body).unwrap()
        ),
        (400, json!({"ok":false,"error":"acp_request_invalid"}))
    );
    let (status, body, _) = call(&route(None), Method::POST, None, &manual("/bin/true"));
    assert_eq!(
        (status, body),
        (
            503,
            json!({"ok":false,"error":"acp_managed_profile_required"})
        )
    );
    let (status, body, _) = call(
        &route(Some(Path::new("relative"))),
        Method::POST,
        None,
        &manual("/bin/true"),
    );
    assert_eq!(
        (status, body),
        (
            503,
            json!({"ok":false,"error":"acp_managed_profile_required"})
        )
    );
    let (status, body, _) = call(&ready, Method::POST, None, &json!({"kind":"manual"}));
    assert_eq!(
        (status, body),
        (400, json!({"ok":false,"error":"acp_request_invalid"}))
    );
}

#[test]
fn a_connection_that_cannot_start_is_kept_as_failed_and_answered_409() {
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    let ready = route(Some(&root));
    let command = root.join("missing-agent");
    let (status, body, _) = call(
        &ready,
        Method::POST,
        None,
        &manual(&command.to_string_lossy()),
    );
    assert_eq!(
        (status, body),
        (409, json!({"ok":false,"error":"acp_probe_launch_invalid"}))
    );
    let rows = codevalanche_agent_runtime::acp_connections::store::list(&root).unwrap();
    assert_eq!(
        (rows[0]["state"].as_str(), rows[0]["error"].as_str()),
        (Some("failed"), Some("acp_probe_launch_invalid"))
    );
    // A registry agent needs the catalog; without one Node answers the same way.
    let registry = json!({"requestId":"00000000-0000-4000-9000-000000000002","kind":"registry","agentId":"some-agent","label":""});
    let (status, body, _) = call(&ready, Method::POST, None, &registry);
    assert_eq!(
        (status, body),
        (409, json!({"ok":false,"error":"acp_registry_unavailable"}))
    );
    // PATCH acts on the row it was given the revision of.
    let id = rows[0]["connectionId"].as_str().unwrap();
    let stale = json!({"action":"probe","connectionId":id,"expectedRevision":1});
    let (status, body, _) = call(&ready, Method::PATCH, None, &stale);
    assert_eq!(
        (status, body),
        (409, json!({"ok":false,"error":"acp_configuration_changed"}))
    );
    let current = rows[0]["revision"].as_u64().unwrap();
    let (status, body, _) = call(
        &ready,
        Method::PATCH,
        None,
        &json!({"action":"configure","connectionId":id,"expectedRevision":current,"changes":{"label":"Renamed"}}),
    );
    assert_eq!(
        (
            status,
            body["ok"].clone(),
            body["connectionId"].as_str().map(str::to_owned)
        ),
        (200, json!(true), Some(id.to_owned()))
    );
}

#[test]
fn the_sign_in_stream_ends_with_one_result_line() {
    let temp = tempfile::tempdir().unwrap();
    let ready = route(Some(temp.path()));
    let ask = json!({"action":"authenticate","connectionId":"cvconn_00000000-0000-4000-8000-000000000001","expectedRevision":1,"methodId":"login"});
    let (status, body, answer) = call(&ready, Method::PATCH, Some("application/x-ndjson"), &ask);
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({"type":"result","ok":false,"error":"acp_configuration_changed"})
    );
    assert!(answer
        .headers
        .iter()
        .any(|(k, v)| k == "content-type" && v == "application/x-ndjson"));
    assert!(answer.body.ends_with(b"\n"));
    // Any other Accept header is the ordinary JSON answer.
    let (status, body, _) = call(&ready, Method::PATCH, Some("application/json"), &ask);
    assert_eq!(
        (status, body),
        (409, json!({"ok":false,"error":"acp_configuration_changed"}))
    );
}

#[test]
fn the_challenge_lines_reach_the_reader_while_the_sign_in_is_still_running() {
    use std::time::Duration;
    let (sender, lines) = std::sync::mpsc::channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut stream = SignInStream { sign_in: SignIn { lines, cancelled: cancelled.clone() } };
    // Nothing yet: the stream is open and waits.
    assert!(matches!(stream.next_frame(Duration::from_millis(5)), StreamFrame::Pending));
    let challenge = json!({"type":"authentication_url","url":"https://auth.kimi.com/device","instructions":"Open it"});
    sender.send(challenge.clone()).unwrap();
    // The line is readable before the result exists.
    let StreamFrame::Data(first) = stream.next_frame(Duration::from_millis(500)) else { panic!("a challenge line") };
    assert_eq!(first, format!("{challenge}\n").into_bytes());
    assert!(matches!(stream.next_frame(Duration::from_millis(5)), StreamFrame::Pending));
    let result = json!({"type":"result","ok":true,"connectionId":"cvconn_x","state":"initialized"});
    sender.send(result.clone()).unwrap();
    drop(sender);
    let StreamFrame::Data(last) = stream.next_frame(Duration::from_millis(500)) else { panic!("the result line") };
    assert_eq!(last, format!("{result}\n").into_bytes());
    assert!(matches!(stream.next_frame(Duration::from_millis(5)), StreamFrame::End));
    // Closing the response cancels the sign-in, as the request's abort signal does in Node.
    assert!(!cancelled.load(std::sync::atomic::Ordering::Acquire));
    drop(stream);
    assert!(cancelled.load(std::sync::atomic::Ordering::Acquire));
}

#[test]
fn a_failed_sign_in_streams_one_result_line_and_ends() {
    use std::time::Duration;
    let temp = tempfile::tempdir().unwrap();
    let ready = route(Some(temp.path()));
    let ask = json!({"action":"authenticate","connectionId":"cvconn_00000000-0000-4000-8000-000000000001","expectedRevision":1,"methodId":"login"});
    let mut stream = SignInStream { sign_in: ready.start_sign_in(temp.path().to_path_buf(), ask) };
    let mut text = String::new();
    loop {
        match stream.next_frame(Duration::from_secs(5)) {
            StreamFrame::Data(bytes) => text.push_str(&String::from_utf8(bytes).unwrap()),
            StreamFrame::Pending => panic!("the sign-in did not end: {text}"),
            StreamFrame::End => break,
        }
    }
    assert_eq!(text, format!("{}\n", json!({"type":"result","ok":false,"error":"acp_configuration_changed"})));
}

// --- the dedicated installers ---------------------------------------------------

struct Served {
    status: u16,
    requested: std::sync::Mutex<Vec<(String, &'static str, usize, u64)>>,
}
impl codevalanche_ai_connections::HttpTransport for Served {
    fn execute(
        &self,
        request: codevalanche_ai_connections::HttpRequest,
    ) -> Result<codevalanche_ai_connections::HttpResponse, codevalanche_ai_connections::TransportError> {
        self.requested.lock().unwrap().push((request.url, request.purpose, request.max_bytes, request.timeout_ms));
        Ok(codevalanche_ai_connections::HttpResponse { status: self.status, headers: BTreeMap::new(), body: b"not the publisher's bytes".to_vec() })
    }
}
fn doors(root: &Path, environment: BTreeMap<String, String>, transport: Option<Arc<dyn codevalanche_ai_connections::HttpTransport>>) -> Doors {
    Doors { root: root.to_path_buf(), transport, fixture_archive_digest: None, registry: None, environment, cancelled: Arc::new(AtomicBool::new(false)), challenges: None }
}
fn dedicated(id: &str) -> Dedicated {
    Dedicated { id: id.into(), label: id.into(), protocol: "acp".into() }
}

#[test]
fn a_publisher_binary_is_fetched_for_its_pin_and_refused_when_its_bytes_are_not_the_pinned_ones() {
    let dir = tempfile::tempdir().unwrap();
    let served = Arc::new(Served { status: 200, requested: Default::default() });
    let door = doors(dir.path(), BTreeMap::new(), Some(served.clone()));
    let refused = door.install_dedicated(&dedicated("opencode"), dir.path()).err();
    assert_eq!(refused.as_deref(), Some("dedicated_agent_integrity_mismatch"));
    let asked = served.requested.lock().unwrap().clone();
    assert_eq!(asked.len(), 1);
    assert!(asked[0].0.ends_with("/opencode-windows-x64.zip"), "{}", asked[0].0);
    assert_eq!(asked[0].1, "artifact_download");
    assert_eq!(asked[0].2, 512 * 1024 * 1024 + 1);
    // The largest build, 236 MB, arrives in time on a line of one megabit a second.
    assert!(asked[0].3 >= 236 * 8 * 1000, "{}", asked[0].3);
    // Nothing is left in the managed folder (the digest is checked before anything is created).
    assert!(!dir.path().join("acp-installs").exists());

    let missing = Arc::new(Served { status: 404, requested: Default::default() });
    let door = doors(dir.path(), BTreeMap::new(), Some(missing));
    assert_eq!(door.install_dedicated(&dedicated("kimi-code"), dir.path()).err().as_deref(), Some("dedicated_agent_download_failed"));
    let door = doors(dir.path(), BTreeMap::new(), None);
    assert_eq!(door.install_dedicated(&dedicated("grok-build"), dir.path()).err().as_deref(), Some("acp_setup_unavailable"));
}

/// The person's own `agy` is connected as it is, and nothing is downloaded.
/// Needs FN3_ACP_FIXTURE (it answers `--version` like agy); skipped without it.
#[test]
fn antigravity_already_installed_on_the_pc_is_connected_without_a_download() {
    let Some(fixture) = std::env::var_os("FN3_ACP_FIXTURE") else { return };
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("agy").join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let program = if cfg!(windows) { "agy.exe" } else { "agy" };
    std::fs::copy(&fixture, bin.join(program)).unwrap();
    let mut environment: BTreeMap<String, String> = std::env::vars().filter(|(k, _)| k.eq_ignore_ascii_case("SystemRoot")).collect();
    environment.insert("PATH".into(), dir.path().join("empty").to_string_lossy().into_owned());
    environment.insert("LOCALAPPDATA".into(), dir.path().to_string_lossy().into_owned());
    environment.insert("FN3_ACP_VERSION".into(), "1.6.2".into());
    // No transport at all: a download would fail with acp_setup_unavailable.
    let door = doors(dir.path(), environment.clone(), None);
    let installed = door.install_dedicated(&dedicated("antigravity"), dir.path()).unwrap();
    assert_eq!(installed.command, bin.join(program).to_string_lossy());
    assert_eq!(installed.args, ["acp"]);
    assert_eq!((&installed.installation["distribution"], &installed.installation["version"]), (&json!("user"), &json!("1.6.2")));
    assert!(!dir.path().join("acp-installs").exists(), "nothing downloaded");
    if platform() == "win32" && arch() == "x64" {
        let route = AcpConnectionsRoute::new(None, Box::new(|| None), environment);
        let (_, body, _) = call(&route, Method::GET, None, &Value::Null);
        let antigravity = body["agents"].as_array().unwrap().iter().find(|a| a["id"] == "antigravity").cloned().unwrap();
        assert_eq!(antigravity, json!({"id":"antigravity","label":"Antigravity","version":"1.6.2","installed":true}));
    }
    // Without it, the pinned Google build is downloaded as before.
    let empty = tempfile::tempdir().unwrap();
    let door = doors(empty.path(), BTreeMap::from([("LOCALAPPDATA".to_owned(), empty.path().to_string_lossy().into_owned())]), None);
    assert_eq!(door.install_dedicated(&dedicated("antigravity"), empty.path()).err().as_deref(), Some("acp_setup_unavailable"));
}

/// At start, the person's own signed-in `agy` becomes a ready
/// connection in the background, once per profile. Needs FN3_ACP_FIXTURE.
#[test]
fn at_start_a_signed_in_agy_on_the_pc_is_connected_by_itself_once() {
    let Some(fixture) = std::env::var_os("FN3_ACP_FIXTURE") else { return };
    if !(platform() == "win32" && arch() == "x64") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("agy").join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::copy(&fixture, bin.join("agy.exe")).unwrap();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let mut environment: BTreeMap<String, String> = std::env::vars().filter(|(k, _)| k.eq_ignore_ascii_case("SystemRoot")).collect();
    environment.insert("PATH".into(), dir.path().join("empty").to_string_lossy().into_owned());
    environment.insert("LOCALAPPDATA".into(), dir.path().to_string_lossy().into_owned());
    environment.insert("FN3_ACP_AUTH".into(), json!([{"id":"oauth-personal","name":"Log in with Google"}]).to_string());
    let route = AcpConnectionsRoute::new(Some(profile.to_string_lossy().into_owned()), Box::new(|| None), environment);
    route.adopt_own_antigravity().expect("started").join().unwrap();
    assert!(route.adopt_own_antigravity().is_none(), "once per profile and process");
    let rows = codevalanche_agent_runtime::acp_connections::store::list(&profile).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((&rows[0]["agentId"], &rows[0]["state"], &rows[0]["probe"]["sessionCreated"]), (&json!("dedicated:antigravity"), &json!("initialized"), &json!(true)));
    assert!(!profile.join("acp-installs").exists(), "nothing downloaded");
}

#[cfg(unix)]
#[test]
fn pi_is_the_persons_own_install_and_is_never_installed_by_the_app() {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let bin = base.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let environment: BTreeMap<String, String> = [("PATH".to_owned(), bin.to_string_lossy().into_owned())].into();
    let served = Arc::new(Served { status: 200, requested: Default::default() });
    let door = doors(&base, environment.clone(), Some(served.clone()));
    // No Pi on the person's machine: not installed, and nothing is downloaded or run.
    assert_eq!(door.install_dedicated(&dedicated("pi"), &base).err().as_deref(), Some("acp_package_manager_missing"));
    assert!(served.requested.lock().unwrap().is_empty());
    let (_, body, _) = call(&AcpConnectionsRoute::new(None, Box::new(|| None), environment.clone()), Method::GET, None, &Value::Null);
    assert!(!body["agents"].as_array().unwrap().iter().any(|a| a["id"] == "pi"));

    use std::os::unix::fs::PermissionsExt;
    let node = bin.join("node");
    std::fs::write(&node, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
    let package = base.join("lib/node_modules/@earendil-works/pi-coding-agent");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    std::fs::write(package.join("package.json"), json!({"name":"@earendil-works/pi-coding-agent","version":"1.3.0","bin":{"pi":"dist/cli.js"}}).to_string()).unwrap();
    std::fs::write(package.join("dist/cli.js"), "x\n").unwrap();
    std::fs::set_permissions(package.join("dist/cli.js"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::os::unix::fs::symlink(package.join("dist/cli.js"), bin.join("pi")).unwrap();
    let installed = door.install_dedicated(&dedicated("pi"), &base).unwrap();
    assert_eq!(installed.command, node.to_string_lossy());
    assert_eq!(installed.installation["distribution"], "user");
    assert_eq!(installed.args[0], std::fs::canonicalize(package.join("dist/cli.js")).unwrap().to_string_lossy());
    assert!(served.requested.lock().unwrap().is_empty(), "nothing is fetched for Pi");
}

#[test]
fn shell_pressure_on_sign_in_releases_the_writer_on_drop() {
    use std::sync::mpsc::{channel, TrySendError};
    use std::time::Duration;
    let (writer, lines) = sign_in_channel();
    let probe = writer.clone();
    let (filled, ready) = channel();
    let worker = std::thread::spawn(move || {
        for sent in 0..1024 {
            if writer.send(json!({"type":"authentication_url","instructions":"x".repeat(8192)})).is_err() {
                return sent;
            }
            if sent == 7 {
                filled.send(()).unwrap();
            }
        }
        1024
    });
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    let ninth = probe.try_send(json!({"type":"authentication_url","instructions":"x".repeat(8192)}));
    drop(lines);
    let held = worker.join().unwrap();
    eprintln!("sign-in held={held}");
    assert!(matches!(ninth, Err(TrySendError::Full(_))));
    assert_eq!(held, 8);
}

#[test]
fn shell_pressure_on_buffered_fallback_reports_oversize() {
    let (sender, lines) = sign_in_channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let worker = std::thread::spawn(move || {
        for _ in 0..300 {
            if sender.send(json!({"type":"authentication_url","instructions":"a".repeat(8192)})).is_err() {
                break;
            }
        }
        let _ = sender.send(json!({"type":"result","ok":true}));
    });
    let body = buffered_sign_in(SignIn { lines, cancelled: cancelled.clone() });
    worker.join().unwrap();
    eprintln!("buffered fallback={} B", body.len());
    assert!(body.len() <= 1024 * 1024);
    assert!(cancelled.load(std::sync::atomic::Ordering::Acquire));
    let last: Value = serde_json::from_str(body.lines().last().unwrap()).unwrap();
    assert_eq!(last["type"], "result");
    assert_eq!(last["ok"], false);
}
