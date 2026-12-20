use codevalanche_browser_runtime::{BrowserAuthority, BrowserRequest, BrowserSubject};
use serde_json::{json, Value};
use std::collections::HashMap;
fn request_headers(socket: &mut std::net::TcpStream) -> Option<String> {
    use std::io::Read;
    socket.set_nonblocking(false).ok()?;
    socket
        .set_read_timeout(Some(std::time::Duration::from_secs(2)))
        .ok()?;
    let mut bytes = vec![];
    let mut chunk = [0; 2048];
    while !bytes.windows(4).any(|part| part == b"\r\n\r\n") && bytes.len() < 65536 {
        match socket.read(&mut chunk) {
            Ok(0) => return None,
            Ok(count) => bytes.extend_from_slice(&chunk[..count]),
            Err(_) => return None,
        }
    }
    bytes
        .windows(4)
        .any(|part| part == b"\r\n\r\n")
        .then(|| String::from_utf8_lossy(&bytes).into_owned())
}

fn subject() -> BrowserSubject {
    BrowserSubject {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        roles: vec!["owner".into()],
        disabled_actions: vec![],
    }
}
fn request(method: &str, path: &str, body: Value) -> BrowserRequest {
    BrowserRequest {
        method: method.into(),
        path: path.into(),
        query: vec![],
        headers: vec![],
        body: serde_json::to_vec(&body).unwrap(),
        subject: subject(),
        app_origin: "http://127.0.0.1:3000".into(),
    }
}
fn environment(root: &std::path::Path) -> HashMap<String, String> {
    HashMap::from([
        (
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
            root.join("profile/settings.json").to_str().unwrap().into(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            root.join("workspaces").to_str().unwrap().into(),
        ),
        (
            "CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE".into(),
            std::env::var("FN5_CHROMIUM").unwrap_or_default(),
        ),
    ])
}

#[test]
fn all_six_routes_have_a_native_owner_and_playwright_is_explicit() {
    let root = tempfile::tempdir().unwrap();
    let mut env = environment(root.path());
    let authority = BrowserAuthority::from_values(&env).unwrap();
    for path in [
        "/api/codevalanche-desktop/browser-reachability",
        "/api/codevalanche-desktop/browser/consent",
        "/api/codevalanche-desktop/browser/downloads",
        "/api/codevalanche-desktop/browser/history",
        "/api/codevalanche-desktop/browser/screenshot",
        "/api/codevalanche-desktop/browser/studio-bootstrap",
    ] {
        assert!(authority.handles(path), "{path}");
    }
    env.insert(
        "CODEVALANCHE_DESKTOP_BROWSER_BACKEND".into(),
        "playwright".into(),
    );
    assert!(BrowserAuthority::from_values(&env).is_none());
    let answer = authority.answer(request(
        "GET",
        "/api/codevalanche-desktop/browser/history",
        Value::Null,
    ));
    assert_eq!(answer.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&answer.body).unwrap(),
        json!({"ok":true,"entries":[]})
    );
}

#[test]
fn settings_writes_preserve_rbac_and_constraints() {
    let root = tempfile::tempdir().unwrap();
    let authority = BrowserAuthority::from_values(&environment(root.path())).unwrap();
    for role in ["viewer", "auditor", "editor"] {
        let mut input = request(
            "POST",
            "/api/codevalanche-desktop/browser/history",
            json!({"workspaceId":"fixture","url":"https://example.test/"}),
        );
        input.subject.roles = vec![role.into()];
        assert_eq!(authority.answer(input).status, 403);
    }
    let mut input = request(
        "POST",
        "/api/codevalanche-desktop/browser/history",
        json!({"workspaceId":"fixture","url":"https://example.test/"}),
    );
    input.subject.disabled_actions = vec!["desktop.settings_write".into()];
    assert_eq!(authority.answer(input).status, 403);
    assert!(!root.path().join("profile/browser-history.json").exists());
}

#[test]
fn runtime_refusals_keep_visible_authorization_messages() {
    let root = tempfile::tempdir().unwrap();
    let authority = BrowserAuthority::from_values(&environment(root.path())).unwrap();
    for (roles, path, expected) in [
        (
            vec!["viewer"],
            "/api/codevalanche-desktop/browser/history",
            "desktop.settings_write requires owner or tenant_admin role.",
        ),
        (
            vec!["auditor", "tenant_admin"],
            "/api/codevalanche-desktop/browser/screenshot",
            "Auditor role may not write, export, or invoke tools.",
        ),
        (
            vec!["tenant_operator"],
            "/api/codevalanche-desktop/browser/screenshot",
            "Tenant scope tool.invoke requires editor/owner/tenant_admin.",
        ),
    ] {
        let mut input = request("POST", path, json!({}));
        input.subject.roles = roles.into_iter().map(str::to_owned).collect();
        let response = authority.answer(input);
        assert_eq!(response.status, 403);
        assert_eq!(
            serde_json::from_slice::<Value>(&response.body).unwrap(),
            json!({"ok":false,"error":expected,"reasons":["insufficient-rights"]})
        );
    }
    let mut input = request(
        "OPTIONS",
        "/api/codevalanche-desktop/browser/history",
        Value::Null,
    );
    input.subject.disabled_actions = vec!["workspace.read".into()];
    assert_eq!(authority.answer(input).status, 204);
}

#[test]
fn screenshot_policy_and_receipt_are_conserved() {
    let fixtures: Value = serde_json::from_str(include_str!("screenshot-baseline.json")).unwrap();
    for row in fixtures["policies"].as_array().unwrap() {
        assert_eq!(
            codevalanche_browser_runtime::screenshot_policy(&row["input"]),
            row["result"]
        );
    }
    let receipt = codevalanche_browser_runtime::screenshot_receipt(
        "launch-fixture",
        "local-dev",
        "workspace-fixture",
        "http://127.0.0.1:5173/deep#ignored",
        480,
        360,
        &"a".repeat(64),
        "2026-10-28T12:00:00.000Z",
    );
    assert_eq!(receipt, fixtures["receipt"]);
}

#[test]
fn trusted_studio_origin_admits_only_its_exact_loopback_origin_and_path() {
    let approved = json!({"url":"http://127.25.9.7:43123/studio/project#fragment","appOrigin":"http://127.25.9.7:43123","appPort":43123});
    assert_eq!(
        codevalanche_browser_runtime::screenshot_policy(&approved)["allowed"],
        true
    );
    for (url, app) in [
        ("http://127.25.9.8:43123/studio", "http://127.25.9.7:43123"),
        ("http://127.25.9.7:43123/private", "http://127.25.9.7:43123"),
        (
            "http://192.168.1.2:43123/studio",
            "http://192.168.1.2:43123",
        ),
    ] {
        assert_eq!(
            codevalanche_browser_runtime::screenshot_policy(
                &json!({"url":url,"appOrigin":app,"appPort":43123})
            )["allowed"],
            false
        );
    }
    assert_eq!(
        codevalanche_browser_runtime::screenshot_policy(
            &json!({"url":"http://127.25.9.7:43123/studio","appPort":43123})
        )["allowed"],
        false
    );
}

#[test]
fn studio_cookie_capture_is_origin_bound_and_never_copies_session_credentials() {
    use std::{
        io::Write,
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
        thread,
        time::Duration,
    };
    let root = tempfile::tempdir().unwrap();
    let mut env = environment(root.path());
    env.insert(
        "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
        root.path()
            .join("browser-temp")
            .to_string_lossy()
            .into_owned(),
    );
    let authority = BrowserAuthority::from_values(&env).unwrap();
    let listener = TcpListener::bind("127.25.9.7:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let done = stop.clone();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let server_seen = seen.clone();
    let server = thread::spawn(move || {
        while !done.load(Ordering::Acquire) {
            if let Ok((mut socket, _)) = listener.accept() {
                let Some(wire) = request_headers(&mut socket) else {
                    continue;
                };
                server_seen.lock().unwrap().push(wire.clone());
                let permitted = wire
                    .to_ascii_lowercase()
                    .contains("cookie: codevalanche_proxy_client=fixture-client");
                let body = if permitted {
                    "<title>Authorized Studio</title><p>Protected fixture</p>"
                } else {
                    "<title>Forbidden</title>"
                };
                let _ = write!(
                    socket,
                    "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    if permitted { "200 OK" } else { "403 Forbidden" },
                    body.len()
                );
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }
    });
    let mut input = request(
        "POST",
        "/api/codevalanche-desktop/browser/screenshot",
        json!({"url":format!("{origin}/studio"),"width":480,"height":360}),
    );
    input.app_origin = origin;
    input.headers.push(("cookie".into(),"codevalanche_proxy_client=fixture-client; codevalanche_session=must-never-be-forwarded; unrelated=secret".into()));
    let answer = authority.answer(input);
    stop.store(true, Ordering::Release);
    server.join().unwrap();
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    let seen = seen.lock().unwrap();
    assert!(seen.iter().any(|wire| wire
        .to_ascii_lowercase()
        .contains("cookie: codevalanche_proxy_client=fixture-client")));
    assert!(!seen
        .iter()
        .any(|wire| wire.contains("must-never-be-forwarded") || wire.contains("unrelated=secret")));
}

#[test]
fn retired_producer_cannot_admit_launch_free_questions_or_affect_other_owners() {
    use codevalanche_browser_runtime::PRODUCER_GENERATION_HEADER;
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("profile")).unwrap();
    std::fs::write(
        root.path().join("profile/settings.json"),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
            .to_string(),
    )
    .unwrap();
    let authority = BrowserAuthority::from_values(&environment(root.path())).unwrap();
    let prepare = |generation: Option<&str>| {
        let mut input = request(
            "POST",
            "/api/codevalanche-desktop/browser/preview",
            json!({"action":"consent_open","workspaceId":"fixture","sessionKey":"fixture:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true}),
        );
        if let Some(generation) = generation {
            input
                .headers
                .push((PRODUCER_GENERATION_HEADER.into(), generation.into()));
        }
        input
    };
    let a = authority.answer(prepare(Some("generation-a")));
    let b = authority.answer(prepare(Some("generation-b")));
    let native = authority.answer(prepare(None));
    for answer in [&a, &b, &native] {
        assert_eq!(answer.status, 200);
    }
    let id = |answer: &codevalanche_browser_runtime::BrowserAnswer| {
        serde_json::from_slice::<Value>(&answer.body).unwrap()["result"]["requestId"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let a = id(&a);
    let b = id(&b);
    let native = id(&native);
    authority.retire_producer_generation("generation-a");
    let after = authority.answer(request(
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        Value::Null,
    ));
    let wire = String::from_utf8(after.body).unwrap();
    assert!(!wire.contains(&a));
    assert!(wire.contains(&b));
    assert!(wire.contains(&native));
    let refused = authority.answer(prepare(Some("generation-a")));
    assert_eq!(refused.status, 500);
    assert_eq!(
        serde_json::from_slice::<Value>(&refused.body).unwrap()["code"],
        "BrowserActionCancelled"
    );
}

#[test]
fn cancel_revokes_signed_producer_run_tokens_and_refuses_late_answers() {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("profile")).unwrap();
    std::fs::write(
        root.path().join("profile/settings.json"),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
            .to_string(),
    )
    .unwrap();
    let authority = BrowserAuthority::from_values(&environment(root.path())).unwrap();
    let mut prepared = request(
        "POST",
        "/api/codevalanche-desktop/browser/preview",
        json!({"action":"consent_open","workspaceId":"fixture","sessionKey":"fixture:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true}),
    );
    prepared.headers.push((
        codevalanche_browser_runtime::PRODUCER_GENERATION_HEADER.into(),
        "generation-a".into(),
    ));
    let answer = authority.answer(prepared.clone());
    let id = serde_json::from_slice::<Value>(&answer.body).unwrap()["result"]["requestId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut control = prepared.clone();
    control.body =
        serde_json::to_vec(&json!({"action":"cancel","workspaceId":"fixture","runKey":"run"}))
            .unwrap();
    assert_eq!(authority.answer(control).status, 200);
    let late = authority.answer(request(
        "POST",
        "/api/codevalanche-desktop/browser/consent",
        json!({"requestId":id,"decision":"allow_always"}),
    ));
    assert_ne!(late.status, 200);
    let answer = authority.answer(prepared);
    assert!(
        !String::from_utf8(answer.body)
            .unwrap()
            .contains("\"pending\":true"),
        "cancelled signal-bound run must not create another question"
    );
}

#[test]
fn screenshot_http_owner_preserves_missing_null_and_numeric_dimensions() {
    use std::{
        io::Write,
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        thread,
        time::Duration,
    };
    let root = tempfile::tempdir().unwrap();
    let mut env = environment(root.path());
    env.insert(
        "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
        root.path().join("browser-temp").to_str().unwrap().into(),
    );
    let authority = BrowserAuthority::from_values(&env).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let done = stop.clone();
    let server = thread::spawn(move || {
        while !done.load(Ordering::Acquire) {
            if let Ok((mut socket, _)) = listener.accept() {
                if request_headers(&mut socket).is_none() {
                    continue;
                }
                let body = include_str!("../fn5-browser-fixture.html");
                let _=write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }
    });
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        for (extra, width, height) in [
            (json!({}), 1440, 960),
            (json!({"width":null,"height":null}), 320, 320),
            (json!({"width":"0x200","height":"0b1010000000"}), 512, 640),
            (json!({"width":480,"height":360}), 480, 360),
        ] {
            let mut body = json!({"url":format!("{origin}/studio"),"capture":"viewport"});
            for (k, v) in extra.as_object().unwrap() {
                body[k] = v.clone();
            }
            let mut input = request("POST", "/api/codevalanche-desktop/browser/screenshot", body);
            input.app_origin = origin.clone();
            let response = authority.answer(input);
            assert_eq!(
                response.status,
                200,
                "{}",
                String::from_utf8_lossy(&response.body)
            );
            assert_eq!(&response.body[..8], b"\x89PNG\r\n\x1a\n");
            assert_eq!(
                u32::from_be_bytes(response.body[16..20].try_into().unwrap()),
                width
            );
            assert_eq!(
                u32::from_be_bytes(response.body[20..24].try_into().unwrap()),
                height
            );
        }
    }));
    stop.store(true, Ordering::Release);
    server.join().unwrap();
    if let Err(error) = result {
        std::panic::resume_unwind(error)
    }
}

#[test]
fn screenshot_ignores_unknown_raw_utf16_fields_before_schema_projection() {
    let root = tempfile::tempdir().unwrap();
    let authority = BrowserAuthority::from_values(&environment(root.path())).unwrap();
    let mut input = request(
        "POST",
        "/api/codevalanche-desktop/browser/screenshot",
        Value::Null,
    );
    input.body =
        br#"{"url":"https://blocked.example/","\ud800":{"x":"\udfff"},"extra":"\ud800"}"#.to_vec();
    let answer = authority.answer(input);
    assert_eq!(answer.status, 400);
    assert_eq!(
        serde_json::from_slice::<Value>(&answer.body).unwrap()["error"],
        "Only Codevalanche Studio or the active workspace preview can be captured."
    );
}
