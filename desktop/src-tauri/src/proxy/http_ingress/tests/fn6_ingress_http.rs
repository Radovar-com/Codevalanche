//! FN6 through the actual authenticated HTTP proxy and production registrations.
//! Every profile, repository, cookie and upstream is synthetic. No Node executable,
//! auth flow, browser, generation, GitHub mutation or deployment is launched.
#[path = "fn6_ingress_fixture.rs"]
mod fixture;
#[path = "fn6_ingress_http_routes.rs"]
mod routes;

use crate::proxy::{
    cookies::{mint_local_owner_cookie, now_ms, SessionAuthority, SessionCookieJar},
    http_ingress::extensions::BODY_CEILING,
};
use codevalanche_workspace_web::ingress::{self, Mount};
use fixture::*;
use serde_json::{json, Value};
use std::{
    io::Read,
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
    assert!(!answer.refused_natively(), "native owner relayed a response to Node");
    assert!(answer
        .headers
        .get("content-type")
        .is_some_and(|s| s.starts_with("application/json")));
    assert!(!String::from_utf8_lossy(&answer.body).contains(PRIVATE));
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
        .join("../..")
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
            .expect("FN6_CENSUS_NODE must explicitly name Node 24.24.0"),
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
    assert_eq!(ready["nodeVersion"], "24.24.0");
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
                        response.refused_natively(),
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
            // Idle until the phase's next due step, or its end.
            let due = next_poll.min(next_matrix).min(next_progress).min(Duration::from_secs(seconds));
            thread::park_timeout(due.saturating_sub(began.elapsed()));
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
        // This test and its fixture now live under `src/proxy`, walked above.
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
