//! The shell's side of the Android pane: the paths, the quit door's two factors, the session's workspace in
//! front of the pane. What the pane answers is replayed against Node in
//! `codevalanche-device-preview/tests/android_*_replay.rs`.
use super::*;
use crate::proxy::http_ingress::session::{AdmittedSession, SessionSource};
use ::http::{HeaderValue, Uri};

fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: "tenant-1".into(),
        user_id: "user-1".into(),
        provider: "oracle".into(),
        source: SessionSource::LocalDev,
        jti: "jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

#[test]
fn only_the_pane_path_names_a_workspace() {
    for (path, want) in [
        ("/api/codevalanche/workspaces/ws-1/android-device", Some("ws-1")),
        ("/api/codevalanche/workspaces/ws-1/android-device?conversationId=c", Some("ws-1")),
        ("/api/codevalanche/workspaces/a%20b/android-device", Some("a b")),
        ("/api/codevalanche/workspaces//android-device", None),
        ("/api/codevalanche/workspaces/a/b/android-device", None),
        ("/api/codevalanche/workspaces/ws-1/ios-preview", None),
        ("/api/codevalanche/workspaces/ws-1/android-device/x", None),
        ("/api/codevalanche/workspaces/%ff/android-device", None),
    ] {
        assert_eq!(workspace_id(path).as_deref(), want, "{path}");
    }
}

fn door(headers: &[(&str, &str)]) -> ExtensionResponse {
    let mut map = HeaderMap::new();
    for (name, value) in headers {
        map.insert(::http::HeaderName::from_bytes(name.as_bytes()).unwrap(), HeaderValue::from_str(value).unwrap());
    }
    Shutdown { token: "a".repeat(64), admission: "b".repeat(64) }.answer(&map)
}

#[test]
fn the_quit_door_needs_both_launch_factors_and_no_browser_headers() {
    let token = "a".repeat(64);
    let admission = "b".repeat(64);
    let good = [(LAUNCH_TOKEN_HEADER, token.as_str()), (ADMISSION_HEADER, admission.as_str())];
    let answer = door(&good);
    assert_eq!((answer.status, String::from_utf8(answer.body).unwrap()), (200, r#"{"ok":true}"#.to_owned()));
    assert!(answer.headers.contains(&("cache-control".into(), "no-store".into())));
    for refused in [
        vec![],
        vec![(LAUNCH_TOKEN_HEADER, token.as_str())],
        vec![(LAUNCH_TOKEN_HEADER, token.as_str()), (ADMISSION_HEADER, "wrong")],
        vec![(LAUNCH_TOKEN_HEADER, "wrong"), (ADMISSION_HEADER, admission.as_str())],
    ] {
        let answer = door(&refused);
        assert_eq!((answer.status, String::from_utf8(answer.body).unwrap()), (403, r#"{"ok":false,"code":"permission"}"#.to_owned()));
    }
    for browser in ["origin", "referer", "cookie"] {
        let mut headers = good.to_vec();
        headers.push((browser, "x"));
        assert_eq!(door(&headers).status, 403, "{browser}");
    }
    let unconfigured = Shutdown { token: String::new(), admission: "b".repeat(64) }.answer(&HeaderMap::new());
    assert_eq!(unconfigured.status, 503);
}

#[test]
fn a_workspace_the_session_cannot_see_is_not_found_with_the_session_headers() {
    let temp = tempfile::tempdir().unwrap();
    let path = |name: &str| {
        let dir = temp.path().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir.to_string_lossy().into_owned()
    };
    let (storage, profile, home) = (path("storage"), path("profile"), path("home"));
    let environment: HashMap<&str, &str> = HashMap::from([
        ("CODEVALANCHE_WORKSPACE_ROOT", storage.as_str()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile.as_str()),
        ("HOME", home.as_str()),
        ("USERPROFILE", home.as_str()),
    ]);
    let handler = build_device(&environment).expect("built from a profile");
    let admitted = session();
    let ask = |uri: &str, method: Method| {
        let uri: Uri = uri.parse().unwrap();
        let headers = HeaderMap::new();
        handler.serve(&ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "x", session: &admitted, body: br#"{"action":"stop"}"# }).unwrap()
    };
    // An id the resource policy refuses, for either method: the session door's own not-found.
    for method in [Method::GET, Method::POST] {
        let answer = ask("/api/codevalanche/workspaces/..%2Fx/android-device?conversationId=c1", method);
        assert_eq!(answer.status, 404);
        assert_eq!(String::from_utf8(answer.body).unwrap(), r#"{"ok":false,"error":"Not found."}"#);
        assert!(answer.headers.contains(&("cache-control".into(), "no-store".into())));
        assert!(answer.headers.contains(&("x-content-type-options".into(), "nosniff".into())));
    }
    // A well-formed id with no registry folder (never created, or deleted): since 1.1.69.1 ("Test 1167",
    // `codevalanche_projects::registry::locations`) the registry answers 404, so the pane gets the session
    // door's not-found, never an "unavailable folder" 409.
    let missing = ask("/api/codevalanche/workspaces/ws-missing/android-device?conversationId=c1", Method::GET);
    assert_eq!(missing.status, 404);
    assert_eq!(String::from_utf8(missing.body).unwrap(), r#"{"ok":false,"error":"Not found."}"#);
    assert!(missing.headers.contains(&("cache-control".into(), "no-store".into())));
    // An adopted project whose own folder was moved away is the registry's own refusal, with its message and
    // status: the registry folder still points at it.
    let pointer = PathBuf::from(&storage).join("tenant-1").join("ws-gone").join(".creator");
    std::fs::create_dir_all(&pointer).unwrap();
    let moved = temp.path().join("moved-away");
    std::fs::write(pointer.join("workspace-root.json"), json!({"rootDir": moved.to_string_lossy()}).to_string()).unwrap();
    let gone = ask("/api/codevalanche/workspaces/ws-gone/android-device?conversationId=c1", Method::GET);
    assert_eq!(gone.status, 409, "{}", String::from_utf8_lossy(&gone.body));
    assert!(String::from_utf8_lossy(&gone.body).contains("no longer available"), "{}", String::from_utf8_lossy(&gone.body));
    let stream = |id: &str| {
        let uri: Uri = format!("/api/codevalanche/workspaces/{id}/android-device?conversationId=c1&stream=1").parse().unwrap();
        let headers = HeaderMap::new();
        let (answer, frames) = handler
            .serve_stream(&ExtensionRequest { method: &Method::GET, uri: &uri, headers: &headers, action: "x", session: &admitted, body: &[] })
            .expect("a stream request")
            .unwrap();
        assert!(frames.is_none());
        answer.status
    };
    assert_eq!(stream("ws-missing"), 404);
    assert_eq!(stream("ws-gone"), 409);
    // The profile root decides where SDK and devices live.
    assert_eq!(profile_root(&environment), Some(PathBuf::from(&profile).join("android")));
    assert_eq!(profile_root(&HashMap::new()), None);
}
