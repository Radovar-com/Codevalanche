//! FN6 through the actual authenticated HTTP proxy and production registrations.
//! Every profile, repository, cookie and upstream is synthetic. No Node executable,
//! auth flow, browser, generation, GitHub mutation or deployment is launched.
#[path = "fn6-ingress-fixture.rs"]
mod fixture;
use codevalanche_desktop_shell::proxy::{
    cookies::{mint_local_owner_cookie, now_ms, SessionAuthority, SessionCookieJar},
    http_ingress::extensions::BODY_CEILING,
};
use codevalanche_workspace_web::ingress::{self, Mount};
use fixture::*;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write,
    net::TcpStream,
    sync::atomic::Ordering,
    thread,
};

struct Case {
    route: &'static str,
    method: &'static str,
    path: String,
    body: Vec<u8>,
    status: Option<u16>,
}
fn cases(domain: &Domain) -> Vec<Case> {
    let mut rows = vec![];
    let mut add = |route, method, path, body: Value, status| {
        rows.push(Case {
            route,
            method,
            path,
            body: if method == "POST" {
                serde_json::to_vec(&body).unwrap()
            } else {
                vec![]
            },
            status,
        })
    };
    add(
        "fn6_github_task",
        "POST",
        domain.path("github-task"),
        json!({}),
        Some(400),
    );
    add(
        "fn6_import_github",
        "POST",
        "/api/codevalanche/workspaces/import-github".into(),
        json!({}),
        Some(400),
    );
    add(
        "fn6_pull_requests",
        "GET",
        domain.path("pull-requests?state=not-a-real-state"),
        Value::Null,
        Some(400),
    );
    add(
        "fn6_pull_requests",
        "POST",
        domain.path("pull-requests"),
        json!({}),
        Some(400),
    );
    add(
        "fn6_pull_request",
        "GET",
        domain.path("pull-requests/0"),
        Value::Null,
        Some(400),
    );
    add(
        "fn6_pull_request_watch",
        "GET",
        domain.path("pull-requests/0/watch"),
        Value::Null,
        Some(400),
    );
    add(
        "fn6_pull_request_watch",
        "POST",
        domain.path("pull-requests/0/watch"),
        json!({"action":"unsupported"}),
        Some(400),
    );
    add(
        "fn6_preview",
        "GET",
        domain.path("preview"),
        Value::Null,
        Some(200),
    );
    add(
        "fn6_preview",
        "POST",
        domain.path("preview"),
        json!({"action":"start"}),
        Some(403),
    );
    add(
        "fn6_preview_logs",
        "GET",
        domain.path("preview/logs"),
        Value::Null,
        Some(200),
    );
    add(
        "fn6_visual_proof",
        "GET",
        domain.path("visual-proof"),
        Value::Null,
        Some(200),
    );
    add(
        "fn6_visual_proof",
        "POST",
        domain.path("visual-proof"),
        json!({"enabled":false}),
        Some(200),
    );
    add(
        "fn6_publish",
        "GET",
        domain.path("publish"),
        Value::Null,
        None,
    );
    add(
        "fn6_publish",
        "POST",
        domain.path("publish"),
        json!({"action":"unsupported"}),
        Some(400),
    );
    add(
        "fn6_vercel",
        "GET",
        "/api/codevalanche-desktop/vercel".into(),
        Value::Null,
        Some(200),
    );
    add(
        "fn6_vercel",
        "POST",
        "/api/codevalanche-desktop/vercel".into(),
        json!({"action":"disconnect"}),
        Some(409),
    );
    rows
}
fn mounted(profile: &Profile, domain: &Domain) -> Mount {
    ingress::mount(
        &profile.user_data,
        domain.services.clone(),
        domain.provider.clone(),
    )
    .unwrap()
}
fn assert_native(answer: &Answer) {
    assert!(!answer.node(), "native owner relayed a response to Node");
    assert!(answer
        .headers
        .get("content-type")
        .is_some_and(|s| s.starts_with("application/json")));
    assert!(!String::from_utf8_lossy(&answer.body).contains(PRIVATE));
}

#[test]
fn flag_off_preserves_the_node_baseline_for_all_ten_paths_and_sixteen_methods() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, false);
    let rows = cases(&domain);
    assert_eq!(rows.len(), 16);
    assert_eq!(
        rows.iter().map(|r| r.route).collect::<BTreeSet<_>>().len(),
        10
    );
    for row in &rows {
        let answer = proxy.call(row.method, &row.path, &row.body);
        assert!(answer.node(), "{} {}", row.method, row.path);
    }
    assert_eq!(
        proxy.launches.load(Ordering::SeqCst),
        1,
        "the first baseline relay wakes the stand-in once"
    );
    let seen = proxy.seen.lock().unwrap();
    assert_eq!(seen.len(), 16);
    for (actual, row) in seen.iter().zip(&rows) {
        assert!(actual
            .head
            .starts_with(&format!("{} {} HTTP/1.1\r\n", row.method, row.path)));
        assert_eq!(actual.body, row.body);
    }
    assert!(domain.host.calls.lock().unwrap().is_empty());
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    assert!(proxy.answers().is_empty());
}

#[test]
fn flag_on_mount_answers_all_ten_paths_and_sixteen_methods_without_waking_node() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let rows = cases(&domain);
    let mut expected = BTreeMap::new();
    for row in &rows {
        let answer = proxy.call(row.method, &row.path, &row.body);
        assert_native(&answer);
        if let Some(status) = row.status {
            assert_eq!(
                answer.status,
                status,
                "{} {}: {}",
                row.method,
                row.path,
                String::from_utf8_lossy(&answer.body)
            );
        } else {
            assert!((200..600).contains(&answer.status));
        }
        assert!(answer.json().get("ok").is_some());
        *expected.entry(row.route).or_insert(0) += 1;
    }
    assert_eq!(proxy.answers(), expected);
    assert!(proxy.relays().is_empty());
    proxy.zero_node();
    let calls = domain.host.calls.lock().unwrap();
    assert_eq!(calls.len(), 16);
    for (call, row) in calls.iter().zip(&rows) {
        assert_eq!(call.method, row.method);
        assert_eq!(call.path, row.path.split('?').next().unwrap());
        assert_eq!(call.body, row.body);
        assert_eq!(call.tenant, "local-dev");
        assert_eq!(call.user, "local-user");
        assert!(!call.action.is_empty());
    }
    let identities = domain.provider.identities.lock().unwrap();
    assert_eq!(identities.len(), 16);
    for identity in identities.iter() {
        assert_eq!(identity.tenant_id, "local-dev");
        assert_eq!(identity.user_id, "local-user");
        assert_eq!(identity.provider, "codevalanche-desktop");
        assert_eq!(identity.source, "local-dev");
        assert!(!identity.jti.is_empty());
        assert!(identity.expires_at_ms > identity.issued_at_ms);
    }
}

#[test]
fn static_preview_start_status_logs_proof_and_stop_share_one_runtime_over_http() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview");
    let start = json!({"action":"start","permissionGrant":{"kind":"codevalanche-studio-preview-start-approval:v2","verified":true,"workspaceId":domain.id(),"category":"browser_preview","source":"user_approved_once"}});
    let body = serde_json::to_vec(&start).unwrap();
    let initial = proxy.call("POST", &path, &body);
    assert_native(&initial);
    assert_eq!(initial.status, 200);
    let launch = initial.json()["session"]["launchId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut running = Value::Null;
    wait_until(|| {
        let response = proxy.get(&path);
        assert_native(&response);
        let session = response.json()["session"].clone();
        if session["status"] == "failed" {
            panic!("native static preview failed: {session}")
        }
        if session["status"] == "running" {
            running = session;
            true
        } else {
            false
        }
    });
    assert_eq!(running["launchId"], launch);
    assert_eq!(
        domain
            .services
            .preview
            .session(&domain.context, domain.id())
            .unwrap()["launchId"],
        launch
    );
    assert_eq!(running["runtimeKind"], "static");
    assert_eq!(running["pid"], Value::Null);
    let port = running["port"].as_u64().unwrap() as u16;
    let mut page = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(
        page,
        "GET / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let page = Answer::read(page);
    assert_eq!(page.status, 200);
    assert!(String::from_utf8_lossy(&page.body).contains("FN6 native HTTP proof"));
    assert!(String::from_utf8_lossy(&page.body).contains("data-codevalanchev2-preview-inspector"));
    let logs = proxy.get(&domain.path("preview/logs?lines=20"));
    assert_native(&logs);
    assert_eq!(logs.json()["launch"]["launchId"], launch);
    assert_eq!(logs.json()["launch"]["workspaceId"], domain.id());
    let proof = proxy.get(&domain.path("visual-proof"));
    assert_native(&proof);
    assert_eq!(proof.json()["web"], true);
    assert_eq!(proof.json()["url"], running["url"]);
    let proof = proxy.call("POST", &domain.path("visual-proof"), br#"{"enabled":true}"#);
    assert_eq!(proof.json()["status"], "ready");
    assert_eq!(proof.json()["launchId"], launch);
    assert_eq!(
        proxy.call("POST", &path, &body).json()["session"]["launchId"],
        launch
    );
    let stopped = proxy.call("POST", &path, br#"{"action":"stop"}"#);
    assert_native(&stopped);
    assert_eq!(stopped.json()["session"]["status"], "stopped");
    assert_ne!(stopped.json()["session"]["launchId"], launch);
    assert_eq!(proxy.get(&path).json()["session"]["status"], "stopped");
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    assert_eq!(
        *domain.hooks.human.lock().unwrap(),
        vec!["preview_start", "preview_start", "preview_stop"]
    );
    assert_eq!(*domain.hooks.disposed.lock().unwrap(), vec![domain.id()]);
    assert_eq!(domain.nodes.0.load(Ordering::SeqCst), 0);
    assert_eq!(domain.processes.0.load(Ordering::SeqCst), 0);
    proxy.zero_node();
    let vercel = proxy.get("/api/codevalanche-desktop/vercel");
    assert_native(&vercel);
    assert_eq!(vercel.status, 200);
    assert_eq!(
        vercel.json(),
        json!({"ok":true,"installed":false,"encryptionAvailable":false,"authenticated":false,"scopes":[],"projects":[],"link":null})
    );
    proxy.zero_node();
}

#[test]
fn json_bytes_chunked_framing_head_and_options_keep_native_contracts() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview?expectedWorkspaceId=unrelated-screen");
    let body = " \r\n{ \"action\" : \"stop\", \"note\" : \"șir 中文\" } \n".as_bytes();
    let answer = proxy.call("POST", &path, body);
    assert_eq!(answer.status, 409);
    assert_native(&answer);
    let chunks: Vec<_> = body.chunks(3).collect();
    let answer = proxy.chunked(&path, &chunks);
    assert_eq!(answer.status, 409);
    assert_native(&answer);
    let calls = domain.host.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].body, body);
    assert_eq!(calls[1].body, body);
    assert_eq!(
        calls[0]
            .query
            .get("expectedWorkspaceId")
            .map(String::as_str),
        Some("unrelated-screen")
    );
    drop(calls);
    let path = domain.path("preview");
    let head = proxy.call("HEAD", &path, &[]);
    assert_eq!(head.status, 200);
    assert!(head.body.is_empty());
    assert!(!head.node());
    let options = proxy.call("OPTIONS", &path, &[]);
    assert_eq!(options.status, 204);
    assert!(options.body.is_empty());
    assert_eq!(
        options.headers.get("allow").map(String::as_str),
        Some("GET, HEAD, OPTIONS, POST")
    );
    assert!(!options.node());
    assert_eq!(
        domain.host.calls.lock().unwrap().last().unwrap().method,
        "HEAD"
    );
    proxy.zero_node();
}

#[test]
fn body_ceiling_is_native_at_the_limit_and_relay_preserves_oversized_bytes() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview");
    let prefix = b"{\"action\":\"unsupported\",\"padding\":\"";
    let suffix = b"\"}";
    let mut body = prefix.to_vec();
    body.resize(BODY_CEILING - suffix.len(), b'x');
    body.extend_from_slice(suffix);
    assert_eq!(body.len(), BODY_CEILING);
    let answer = proxy.call("POST", &path, &body);
    assert_native(&answer);
    assert_eq!(answer.status, 400);
    {
        let calls = domain.host.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert!(
            calls[0].body == body,
            "native body bytes changed at BODY_CEILING"
        );
    }
    proxy.zero_node();
    body.push(b' ');
    assert!(proxy.call("POST", &path, &body).node());
    let chunks: Vec<_> = body.chunks(65537).collect();
    assert!(proxy.chunked(&path, &chunks).node());
    assert_eq!(
        domain.host.calls.lock().unwrap().len(),
        1,
        "over-limit bodies must never reach the native handler"
    );
    let seen = proxy.seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert!(
        seen.iter().all(|r| r.body == body),
        "a replay prefix or chunk was lost"
    );
    assert_eq!(proxy.relays().get("extension_body_large"), Some(&2));
}

#[test]
fn signed_out_expired_and_fenced_sessions_never_resolve_a_native_factory() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let path = domain.path("preview");
    let empty = Proxy::start(
        &profile,
        true,
        SessionCookieJar::new(SessionAuthority::Accounts),
    );
    assert!(empty.get(&path).node());
    assert_eq!(empty.relays().get("session_absent"), Some(&1));
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    let expired = SessionCookieJar::new(SessionAuthority::Accounts);
    expired.adopt(
        mint_local_owner_cookie(SECRET, now_ms() - 7_200_000, 3_600_000)
            .unwrap()
            .value,
        None,
    );
    let expired = Proxy::start(&profile, true, expired);
    assert!(expired.get(&path).node());
    assert_eq!(expired.relays().get("session_invalid"), Some(&1));
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    let fenced = Proxy::local(&profile, true);
    let _fence = fenced.jar.fence_revocation();
    assert!(fenced.get(&path).node());
    assert_eq!(fenced.relays().get("session_fenced"), Some(&1));
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    assert!(domain.host.calls.lock().unwrap().is_empty());
    let gate = Proxy::local(&profile, true);
    let denied = Answer::read(gate.connect("GET", &path, "Content-Length: 0\r\n", false));
    assert_eq!(denied.status, 403);
    gate.zero_node();
    assert!(domain.provider.identities.lock().unwrap().is_empty());
}

#[test]
fn mismatched_actor_or_profile_relays_before_dispatch_and_private_io() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let before = snapshot(profile._temp.path());
    for mode in [1, 2, 3] {
        domain.provider.mode.store(mode, Ordering::SeqCst);
        let answer = proxy.get(&domain.path("preview"));
        assert!(answer.node());
        assert!(!String::from_utf8_lossy(&answer.body).contains(PRIVATE));
        assert!(domain.host.calls.lock().unwrap().is_empty());
        assert_eq!(domain.root_checks.load(Ordering::SeqCst), 0);
        assert_eq!(domain.processes.0.load(Ordering::SeqCst), 0);
        assert_eq!(domain.nodes.0.load(Ordering::SeqCst), 0);
    }
    assert_eq!(proxy.relays().get("fn6_context_binding"), Some(&3));
    assert!(
        snapshot(profile._temp.path()) == before,
        "a rejected binding changed private fixture files"
    );
}

#[test]
fn missing_mount_factory_and_old_lease_drop_preserve_relay_before_action() {
    let profile = Profile::new();
    let first = Domain::new(&profile);
    let proxy = Proxy::local(&profile, true);
    let path = "/api/codevalanche-desktop/vercel";
    assert!(proxy.get(path).node());
    assert_eq!(proxy.relays().get("fn6_context_unavailable"), Some(&1));
    let old = mounted(&profile, &first);
    assert!(!proxy.get(path).node());
    let second = Domain::new(&profile);
    let new = mounted(&profile, &second);
    drop(old);
    assert!(ingress::is_mounted(&profile.user_data));
    let a = proxy.get(path);
    assert_native(&a);
    assert_eq!(first.host.calls.lock().unwrap().len(), 1);
    assert_eq!(second.host.calls.lock().unwrap().len(), 1);
    second.provider.mode.store(4, Ordering::SeqCst);
    assert!(proxy.get(path).node());
    assert_eq!(
        proxy.relays().get("fn6_fixture_factory_unavailable"),
        Some(&1)
    );
    assert_eq!(second.host.calls.lock().unwrap().len(), 1);
    drop(new);
    assert!(!ingress::is_mounted(&profile.user_data));
    assert!(proxy.get(path).node());
    assert_eq!(proxy.relays().get("fn6_context_unavailable"), Some(&2));
}

#[test]
fn live_authority_refusals_and_an_error_after_a_native_write_are_not_replayed() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview");
    domain.host.mode.store(1, Ordering::SeqCst);
    let denied = proxy.get(&path);
    assert_native(&denied);
    assert_eq!(denied.status, 403);
    assert_eq!(denied.json()["code"], "fn6_fixture_denied");
    domain.host.mode.store(2, Ordering::SeqCst);
    let answer = proxy.call("POST", &path, br#"{"action":"stop"}"#);
    assert_native(&answer);
    assert_eq!(answer.status, 409);
    assert_eq!(answer.json()["code"], "fn6_fixture_after_write");
    assert_eq!(
        fs::read(&domain.host.effect_file).unwrap(),
        b"native-effect-once"
    );
    assert_eq!(domain.host.effects.load(Ordering::SeqCst), 1);
    assert_eq!(domain.host.calls.lock().unwrap().len(), 2);
    assert!(proxy.relays().is_empty());
    proxy.zero_node();
}

#[test]
fn session_change_discards_a_read_but_keeps_the_native_write_outcome() {
    for write in [false, true] {
        let profile = Profile::new();
        let domain = Domain::new(&profile);
        let _mount = mounted(&profile, &domain);
        let proxy = Proxy::local(&profile, true);
        let gate = Gate::new();
        *domain.host.gate.lock().unwrap() = Some(gate.clone());
        if write {
            domain.host.mode.store(2, Ordering::SeqCst);
        }
        let path = domain.path("preview");
        let answer = thread::scope(|scope| {
            let _release = Release(gate.clone());
            let pending = scope.spawn(|| {
                if write {
                    proxy.call("POST", &path, br#"{"action":"stop"}"#)
                } else {
                    proxy.get(&path)
                }
            });
            gate.wait_entered();
            let _fence = proxy.jar.fence_revocation();
            gate.release();
            pending.join().unwrap()
        });
        assert_eq!(domain.host.calls.lock().unwrap().len(), 1);
        if write {
            assert_native(&answer);
            assert_eq!(answer.status, 409);
            assert_eq!(domain.host.effects.load(Ordering::SeqCst), 1);
            proxy.zero_node();
        } else {
            assert!(answer.node());
            assert_eq!(proxy.relays().get("state_changed"), Some(&1));
        }
    }
}

#[test]
#[ignore = "Opt-in: FN6_RUN_CENSUS=1 and explicit FN6_CENSUS_NODE; at least 600 seconds per phase"]
fn fn6_ingress_census_600s_idle_and_600s_chat() {
    assert_eq!(std::env::var("FN6_RUN_CENSUS").as_deref(), Ok("1"));
    let seconds = std::env::var("FN6_CENSUS_PHASE_SECONDS")
        .ok()
        .map(|s| s.parse::<u64>().unwrap())
        .unwrap_or(600);
    assert!(
        seconds >= 600,
        "formal census requires at least 600 seconds per phase; use the separately named pilot"
    );
    run_census(seconds, true);
}

#[test]
#[ignore = "Distinct short pilot only: FN6_RUN_CENSUS_PILOT=1 and explicit FN6_CENSUS_NODE"]
fn fn6_ingress_census_short_pilot_not_a_600s_proof() {
    assert_eq!(std::env::var("FN6_RUN_CENSUS_PILOT").as_deref(), Ok("1"));
    let seconds = std::env::var("FN6_CENSUS_PILOT_SECONDS")
        .ok()
        .map(|s| s.parse::<u64>().unwrap())
        .unwrap_or(3);
    assert!((2..=60).contains(&seconds));
    run_census(seconds, false);
}

fn run_census(seconds: u64, formal: bool) {
    use codevalanche_workspace_web_core::{CommandSpec, NativeProcessService, ProcessService};
    use std::{
        path::PathBuf,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .unwrap();
    let artifacts = repo.join(".fn6-tools/fn6-census");
    fs::create_dir_all(&artifacts).unwrap();
    let run = artifacts.join(format!(
        "{}-{}-{}",
        if formal { "formal" } else { "pilot" },
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis(),
        std::process::id()
    ));
    fs::create_dir(&run).unwrap();
    let node = PathBuf::from(
        std::env::var_os("FN6_CENSUS_NODE")
            .expect("FN6_CENSUS_NODE must explicitly name Node 24.18.1"),
    );
    assert!(node.is_absolute() && node.is_file());
    let home = run.join("home");
    let temporary = run.join("tmp");
    let appdata = home.join("AppData/Roaming");
    let localappdata = home.join("AppData/Local");
    for p in [&home, &temporary, &appdata, &localappdata] {
        fs::create_dir_all(p).unwrap();
    }
    let backend = run.join("node-backend");
    fs::create_dir(&backend).unwrap();
    let mut spec = CommandSpec::new(&node, &repo);
    spec.cwd = census_path(&repo).into();
    spec.args = vec![
        census_path(&repo.join("tests/git/fn6-ingress-census-backend.mjs")),
        census_path(&backend),
    ];
    spec.max_output = 256 * 1024;
    for (key, path) in [
        ("HOME", &home),
        ("USERPROFILE", &home),
        ("APPDATA", &appdata),
        ("LOCALAPPDATA", &localappdata),
        ("TEMP", &temporary),
        ("TMP", &temporary),
        ("TMPDIR", &temporary),
    ] {
        spec.env.insert(key.into(), census_path(path));
    }
    spec.env
        .insert("PATH".into(), census_path(node.parent().unwrap()));
    spec.env.insert("NODE_ENV".into(), "test".into());
    spec.env.insert("NO_COLOR".into(), "1".into());
    #[cfg(windows)]
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(value) = std::env::var(key) {
            spec.env.insert(key.into(), value);
        }
    }
    let mut node_process = NativeProcessService
        .spawn(&spec, &run.join("node-backend.log"))
        .unwrap();
    let ready_path = backend.join("ready.json");
    let mut ready = Value::Null;
    wait_until(|| {
        if let Ok(Some(code)) = node_process.try_wait() {
            panic!("Node recorder exited before readiness: {code}")
        }
        if let Ok(bytes) = fs::read(&ready_path) {
            if let Ok(value) = serde_json::from_slice(&bytes) {
                ready = value;
                return true;
            }
        }
        false
    });
    assert_eq!(ready["nodeVersion"], "24.18.1");
    // Retain this synthetic profile intentionally, including on assertion failure.
    // It is under the worktree; neither a real profile nor credentials are read.
    let profile = std::mem::ManuallyDrop::new(Profile::new());
    let domain = Domain::new(&profile);
    let mount = mounted(&profile, &domain);
    let proxy = Proxy::external(
        &profile,
        &format!("http://127.0.0.1:{}", ready["port"].as_u64().unwrap()),
    );
    let source = census_source_hash(&repo);
    let report_path = if formal {
        artifacts.join("report.json")
    } else {
        run.join("pilot-report.json")
    };
    let mut report = json!({"schemaVersion":1,"status":"running","startedAtUnixMs":now_ms(),"formal600sProof":formal,"kind":if formal{"headless-production-proxy-600s-idle-600s-chat"}else{"short-pilot-not-a-600s-proof"},"scope":"Real 131 production proxy, production FN6 registrations and handlers, synthetic native host ports, explicit minimal Node HTTP recorder. No installed Tauri/UI, real application chat, model, agent, authentication flow or deployment.","minimumSecondsPerPhase":seconds,"sourceSha256":source,"nodeVersion":ready["nodeVersion"],"nodePid":ready["pid"],"nodeEnvironment":"env_clear; isolated HOME/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/TMP/TMPDIR; explicit executable PATH; supplied Windows system directories only","syntheticProfile":census_relative(&repo,profile._temp.path()),"runArtifacts":census_relative(&repo,&run),"phases":[],"matrixMethods":16,"matrixPaths":10});
    let save = |report: &Value| {
        fs::write(
            run.join("report.json"),
            serde_json::to_vec_pretty(report).unwrap(),
        )
        .unwrap();
        fs::write(&report_path, serde_json::to_vec_pretty(report).unwrap()).unwrap();
    };
    save(&report);
    census_matrix(&proxy, &domain, "control");
    report["matrixAtStart"] = json!(16);
    let preview = domain.path("preview");
    let start = json!({"action":"start","permissionGrant":{"kind":"codevalanche-studio-preview-start-approval:v2","verified":true,"workspaceId":domain.id(),"category":"browser_preview","source":"user_approved_once"}});
    let start = proxy.phase_call(
        "POST",
        &preview,
        &serde_json::to_vec(&start).unwrap(),
        "control",
    );
    assert_native(&start);
    assert_eq!(start.status, 200);
    let launch = start.json()["session"]["launchId"].clone();
    let mut session = Value::Null;
    wait_until(|| {
        let answer = proxy.phase_call("GET", &preview, &[], "control");
        assert_native(&answer);
        session = answer.json()["session"].clone();
        assert_ne!(session["status"], "failed");
        session["status"] == "running"
    });
    assert_eq!(session["runtimeKind"], "static");
    assert_eq!(session["launchId"], launch);
    let preview_port = session["port"].as_u64().unwrap() as u16;
    let proof = proxy.phase_call(
        "POST",
        &domain.path("visual-proof"),
        br#"{"enabled":true}"#,
        "control",
    );
    assert_eq!(proof.json()["status"], "ready");
    assert_eq!(proof.json()["launchId"], launch);
    report["staticPreview"] = json!({"started":true,"launchId":launch,"pid":session["pid"],"runtimeKind":"static","visualProofReady":true,"stopped":false});
    save(&report);
    let mut pair = 0u64;
    for chat in [false, true] {
        let name = if chat { "chat" } else { "idle" };
        let backend_phase = if formal {
            name
        } else if chat {
            "pilot-chat"
        } else {
            "pilot-idle"
        };
        let before = census_json(&backend.join("state.json"));
        let before_native: u64 = proxy.answers().values().sum();
        let began = Instant::now();
        let phase_started = now_ms();
        let mut next_poll = Duration::ZERO;
        let mut next_matrix = Duration::from_secs(60);
        let mut next_progress = Duration::from_secs(60);
        let mut positive = 0u64;
        let mut native_polls = 0u64;
        eprintln!("FN6_CENSUS_PHASE {name} starting minimum={seconds}s formal={formal}");
        while began.elapsed() < Duration::from_secs(seconds) {
            let elapsed = began.elapsed();
            if elapsed >= next_poll {
                assert_eq!(census_source_hash(&repo),source,"production source changed during census; this run cannot prove the current source");
                for suffix in ["preview", "preview/logs", "visual-proof"] {
                    let response =
                        proxy.phase_call("GET", &domain.path(suffix), &[], backend_phase);
                    assert_native(&response);
                    assert_eq!(response.status, 200);
                    positive += 1;
                    native_polls += 1;
                }
                let vercel = proxy.phase_call(
                    "GET",
                    "/api/codevalanche-desktop/vercel",
                    &[],
                    backend_phase,
                );
                assert_native(&vercel);
                assert_eq!(vercel.status, 200);
                positive += 1;
                native_polls += 1;
                if chat {
                    pair += 1;
                    let body =
                        serde_json::to_vec(&json!({"user":format!("synthetic user {pair}")}))
                            .unwrap();
                    let response =
                        proxy.phase_call("POST", "/api/fn6-census/chat", &body, backend_phase);
                    assert!(
                        response.node(),
                        "chat must reach the explicit Node recorder"
                    );
                    assert_eq!(response.status, 200);
                    assert_eq!(response.json()["ok"], true);
                    assert_eq!(response.json()["ordinal"], pair);
                }
                let state = census_json(&backend.join("state.json"));
                assert_eq!(state["fn6Requests"], 0);
                next_poll = elapsed + Duration::from_secs(if formal { 5 } else { 1 });
            }
            if elapsed >= next_matrix {
                census_matrix(&proxy, &domain, backend_phase);
                next_matrix = elapsed + Duration::from_secs(60);
            }
            if elapsed >= next_progress {
                eprintln!("FN6_CENSUS_PHASE {name} elapsed={}s nativePositive={positive} syntheticPairs={pair}",elapsed.as_secs());
                report["currentPhase"] = json!(name);
                report["currentPhaseElapsedMs"] = json!(elapsed.as_millis() as u64);
                save(&report);
                next_progress = elapsed + Duration::from_secs(60);
            }
            thread::sleep(Duration::from_millis(100));
        }
        let elapsed = began.elapsed();
        assert!(elapsed >= Duration::from_secs(seconds));
        let after = census_json(&backend.join("state.json"));
        assert_eq!(after["fn6Requests"], 0);
        assert!(positive >= 4 && native_polls >= 4);
        if chat {
            assert!(after["chatPairs"].as_u64().unwrap() > before["chatPairs"].as_u64().unwrap());
        } else {
            assert_eq!(after["totalRequests"], before["totalRequests"]);
            assert_eq!(after["chatPairs"], 0);
        }
        let after_native: u64 = proxy.answers().values().sum();
        report["phases"].as_array_mut().unwrap().push(json!({"name":name,"startedAtUnixMs":phase_started,"completedAtUnixMs":now_ms(),"elapsedMs":elapsed.as_millis()as u64,"requiredMinimumSeconds":seconds,"nativeAnsweredRequests":after_native-before_native,"positiveNativeGetResponses":positive,"nativePollRequests":native_polls,"nodeRequestsBefore":before["totalRequests"],"nodeRequestsAfter":after["totalRequests"],"nodeFn6Receipts":after["fn6Requests"],"syntheticChatPairsBefore":before["chatPairs"],"syntheticChatPairsAfter":after["chatPairs"]}));
        save(&report);
        eprintln!(
            "FN6_CENSUS_PHASE {name} complete elapsedMs={} nativePositive={positive}",
            elapsed.as_millis()
        );
    }
    census_matrix(&proxy, &domain, "control");
    report["matrixAtEnd"] = json!(16);
    let logs = proxy.phase_call("GET", &domain.path("preview/logs"), &[], "control");
    assert_eq!(logs.json()["launch"]["launchId"], launch);
    let stopped = proxy.phase_call("POST", &preview, br#"{"action":"stop"}"#, "control");
    assert_native(&stopped);
    assert_eq!(stopped.json()["session"]["status"], "stopped");
    assert!(TcpStream::connect(("127.0.0.1", preview_port)).is_err());
    assert_eq!(domain.nodes.0.load(Ordering::SeqCst), 0);
    assert!(proxy.relays().is_empty());
    let state = census_json(&backend.join("state.json"));
    assert_eq!(state["fn6Requests"], 0);
    assert_eq!(state["chatPairs"], pair);
    assert!(pair > 0);
    assert!(state["byPath"]
        .as_object()
        .unwrap()
        .keys()
        .all(|p| p == "POST /api/fn6-census/chat"));
    let pairs = fs::read_to_string(backend.join("chat-pairs.jsonl")).unwrap();
    assert_eq!(pairs.lines().count() as u64, pair);
    for line in pairs.lines() {
        let value: Value = serde_json::from_str(line).unwrap();
        assert!(value["user"]
            .as_str()
            .unwrap()
            .starts_with("synthetic user "));
        assert!(value["assistant"]
            .as_str()
            .unwrap()
            .starts_with("synthetic assistant "));
    }
    assert_eq!(census_source_hash(&repo), source);
    node_process.stop().unwrap();
    report["status"] = json!("pass");
    report["completedAtUnixMs"] = json!(now_ms());
    report["staticPreview"]["stopped"] = json!(true);
    report["backendStopped"] = json!(true);
    report["nodeFn6Receipts"] = state["fn6Requests"].clone();
    report["persistedSyntheticChatPairs"] = json!(pair);
    report["nativeAnswersByRoute"] = json!(proxy.answers());
    report["nativeRelays"] = json!(proxy.relays());
    report["sourceUnchanged"] = json!(true);
    report["nodeReceipts"] = state;
    save(&report);
    drop(proxy);
    drop(mount);
    drop(domain);
    eprintln!("FN6_CENSUS_REPORT {}", census_relative(&repo, &report_path));
}

fn census_matrix(proxy: &Proxy, domain: &Domain, phase: &str) {
    for row in cases(domain) {
        let answer = proxy.phase_call(row.method, &row.path, &row.body, phase);
        assert_native(&answer);
        if let Some(status) = row.status {
            assert_eq!(answer.status, status, "{} {}", row.method, row.path);
        }
    }
}
fn census_json(path: &std::path::Path) -> Value {
    let mut result = Value::Null;
    wait_until(|| {
        if let Ok(bytes) = fs::read(path) {
            if let Ok(value) = serde_json::from_slice(&bytes) {
                result = value;
                return true;
            }
        }
        false
    });
    result
}
fn census_path(path: &std::path::Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = value.strip_prefix(r"\\?\") {
            return rest.into();
        }
    }
    value.into_owned()
}
fn census_relative(repo: &std::path::Path, path: &std::path::Path) -> String {
    path.canonicalize()
        .ok()
        .and_then(|path| {
            path.strip_prefix(repo)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
        })
        .unwrap_or_else(|| "synthetic-worktree-artifact".into())
}
fn census_source_hash(repo: &std::path::Path) -> String {
    use sha2::{Digest, Sha256};
    use std::path::{Path, PathBuf};
    fn walk(path: &Path, files: &mut Vec<PathBuf>) {
        if path.is_file() {
            files.push(path.into());
            return;
        }
        let mut children: Vec<_> = fs::read_dir(path)
            .unwrap()
            .map(|v| v.unwrap().path())
            .collect();
        children.sort();
        for child in children {
            if child.is_dir() {
                walk(&child, files)
            } else if child
                .extension()
                .is_some_and(|e| ["rs", "js", "json", "mjs"].contains(&e.to_str().unwrap_or("")))
            {
                files.push(child)
            }
        }
    }
    let mut files = vec![];
    for relative in [
        "desktop/src-tauri/src/proxy",
        "desktop/src-tauri/src/fn6_native_routes.rs",
        "desktop/src-tauri/src/native_route_extensions.rs",
        "desktop/native/rust/codevalanche-workspace-web/src",
        "desktop/native/rust/codevalanche-workspace-web-core/src",
        "desktop/native/rust/codevalanche-workspace-preview/src",
        "desktop/native/rust/codevalanche-workspace-github/src",
        "desktop/native/rust/codevalanche-workspace-publishing/src",
        "desktop/native/rust/codevalanche-projects/src",
        "desktop/native/rust/codevalanche-github/src",
        "desktop/native/rust/codevalanche-static-preview/src",
        "desktop/native/rust/codevalanche-preview-node/src",
        "desktop/native/rust/codevalanche-contained-fs/src",
        "tests/git/fn6-ingress-http.rs",
        "tests/git/fn6-ingress-fixture.rs",
        "tests/git/fn6-ingress-census-backend.mjs",
    ] {
        walk(&repo.join(relative), &mut files)
    }
    files.sort();
    let mut hash = Sha256::new();
    for file in files {
        hash.update(
            file.strip_prefix(repo)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/")
                .as_bytes(),
        );
        hash.update([0]);
        hash.update(fs::read(file).unwrap());
        hash.update([0]);
    }
    format!("{:x}", hash.finalize())
}
