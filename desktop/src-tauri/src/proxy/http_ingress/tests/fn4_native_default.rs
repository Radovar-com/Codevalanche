#[path = "../../../../../../tests/chat/fn4-test-support.rs"]
mod support;
use crate::{
    native_route_extensions,
    proxy::http_ingress::{
        extensions::{ExtensionHandler, ExtensionRequest},
        session::{AdmittedSession, SessionSource},
    },
};
use codevalanche_conversations::{Context, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};
fn send(
    handler: &dyn ExtensionHandler,
    session: &AdmittedSession,
    method: &str,
    path: &str,
    body: &Value,
) -> (u16, Value) {
    let method: http::Method = method.parse().unwrap();
    let uri: path_type::Uri = path.parse().unwrap();
    let headers = http::HeaderMap::from_iter([(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    )]);
    let bytes = if method == http::Method::GET {
        vec![]
    } else {
        serde_json::to_vec(body).unwrap()
    };
    let response = handler
        .serve(&ExtensionRequest {
            method: &method,
            uri: &uri,
            headers: &headers,
            action: "workspace.read",
            session,
            body: &bytes,
        })
        .unwrap();
    let json = serde_json::from_slice(&response.body).unwrap();
    (response.status, json)
}
mod path_type {
    pub type Uri = http::Uri;
}
#[test]
fn default_registered_host_serves_its_own_domain_without_a_test_service_install() {
    let root = support::profile("native-default");
    let ctx = Context::new(ProjectsContext {
        storage_root: root.path().join("projects"),
        profile_dir: root.path().join("profile"),
        home_dir: root.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let made = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Default native fixture","templateId":"general_code_project"}),
    )
    .unwrap();
    let wid = made["workspace"]["id"].as_str().unwrap();
    let values = HashMap::from([
        (
            "CODEVALANCHE_NATIVE_ROUTES_FN4".to_string(),
            "1".to_string(),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            ctx.projects.profile_dir.to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            ctx.projects.storage_root.to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_NATIVE_FN4_HOME_DIR".into(),
            ctx.projects.home_dir.to_string_lossy().into(),
        ),
    ]);
    let env = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let registration = native_route_extensions::REGISTERED
        .iter()
        .find(|r| r.name == "fn4")
        .unwrap();
    let handler: Arc<dyn ExtensionHandler> = (registration.build)(&env).unwrap();
    let session = AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "isolated-fixture".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    };
    let path = format!("/api/codevalanche/workspaces/{wid}/conversations");
    let (status, created) = send(
        handler.as_ref(),
        &session,
        "POST",
        &path,
        &json!({"title":"Native default chat"}),
    );
    assert_eq!(status, 201, "{created}");
    let cid = created["conversation"]["id"].as_str().unwrap();
    let (status, body) = send(
        handler.as_ref(),
        &session,
        "POST",
        &format!("{path}/{cid}/messages"),
        &json!({"messages":[{"id":"default-native-input","role":"user","title":"Input","body":"Native default body","createdAt":"2026-10-29T00:00:00.000Z"}]}),
    );
    assert_eq!(status, 201, "{body}");
    for path in [
        format!("/api/codevalanche/workspaces/{wid}/conversation?conversationId={cid}"),
        "/api/codevalanche-desktop/import/status".into(),
        "/api/codevalanche-desktop/voice/synthesis".into(),
    ] {
        let (status, body) = send(handler.as_ref(), &session, "GET", &path, &json!(null));
        assert_eq!(status, 200, "{path}: {body}");
    }
    assert_eq!(
        codevalanche_conversations::messages::list(&ctx, wid, cid)
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn native_profile_boot_uses_the_admitted_cookie_and_shared_interactivity_signal() {
    use crate::proxy::cookies::{now_ms, SessionAuthority, SessionCookieJar};
    use std::sync::atomic::Ordering;
    let root = support::profile("native-boot");
    let profile = root.path().join("profile");
    let home = root.path().join("home");
    let values = BTreeMap::from([
        ("CODEVALANCHE_NATIVE_ROUTES_FN4".into(), "1".into()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            profile.to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            root.path().join("projects").to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_NATIVE_FN4_HOME_DIR".into(),
            home.to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_SESSION_SECRET".into(),
            "native-fn4-boot-synthetic-secret-32".into(),
        ),
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("NODE_ENV".into(), "production".into()),
        (
            "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
            std::env::var("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH").unwrap(),
        ),
    ]);
    let refs = values
        .iter()
        .map(|(k, v): (&String, &String)| (k.as_str(), v.as_str()))
        .collect();
    let row = native_route_extensions::REGISTERED
        .iter()
        .find(|r| r.name == "fn4")
        .unwrap();
    let _handler = (row.build)(&refs).unwrap();
    assert!(!native_route_extensions::schedule_fn4_at_boot(&values, None).unwrap());
    assert!(!native_route_extensions::schedule_fn4_at_boot(&values, Some("invalid")).unwrap());
    assert!(!profile.exists());
    let jar = SessionCookieJar::new(SessionAuthority::local_owner(
        "native-fn4-boot-synthetic-secret-32",
    ));
    let cookie = jar.current(now_ms()).unwrap();
    assert!(native_route_extensions::fn4_boot_available(
        &values,
        Some(&cookie),
        Some("1"),
        Some("1"),
        Some(root.path())
    ));
    assert!(!native_route_extensions::fn4_boot_available(
        &values,
        Some(&cookie),
        Some("1"),
        None,
        Some(root.path())
    ));
    let mut database = values.clone();
    database.insert(
        "CODEVALANCHE_ENTITLEMENTS_ADAPTER".into(),
        "database".into(),
    );
    assert!(!native_route_extensions::fn4_boot_available(
        &database,
        Some(&cookie),
        Some("1"),
        Some("1"),
        Some(root.path())
    ));
    assert!(native_route_extensions::schedule_fn4_at_boot(&values, Some(&cookie)).unwrap());
    assert!(!native_route_extensions::schedule_fn4_at_boot(&values, Some(&cookie)).unwrap());
    native_route_extensions::mark_studio_interactive();
    assert!(native_route_extensions::studio_interactivity_signal().load(Ordering::Acquire));
    assert!(
        !profile.exists(),
        "The scheduling floor must precede any persisted opt-in read/write effects"
    );
}
#[test]
fn a_trusted_operator_speech_endpoint_remains_available_without_installing_a_managed_model() {
    let root = support::profile("native-operator");
    let values = HashMap::from([
        ("CODEVALANCHE_NATIVE_ROUTES_FN4".to_string(), "1".into()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            root.path().join("profile").to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_NATIVE_FN4_HOME_DIR".into(),
            root.path().join("home").to_string_lossy().into(),
        ),
        (
            "CODEVALANCHE_VOICE_LOCAL_ENDPOINT".into(),
            "http://127.0.0.1:9/v1".into(),
        ),
        (
            "CODEVALANCHE_VOICE_LOCAL_MODEL".into(),
            "fixture-whisper".into(),
        ),
        (
            "CODEVALANCHE_VOICE_LOCAL_TOKEN".into(),
            "synthetic-native-token".into(),
        ),
    ]);
    let refs = values
        .iter()
        .map(|(k, v): (&String, &String)| (k.as_str(), v.as_str()))
        .collect();
    let row = native_route_extensions::REGISTERED
        .iter()
        .find(|r| r.name == "fn4")
        .unwrap();
    let handler = (row.build)(&refs).unwrap();
    let session = AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "fixture".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    };
    let (status, answer) = send(
        handler.as_ref(),
        &session,
        "GET",
        "/api/codevalanche-desktop/voice/transcribe?route=local&fallback=0&modelId=fixture",
        &json!(null),
    );
    assert_eq!(status, 200);
    assert_eq!(answer["available"], true, "{answer}");
    assert_eq!(answer["engine"], "local");
    assert!(!answer.to_string().contains("synthetic-native-token"));
}
#[test]
fn operator_declarations_reject_nonlocal_schemes_and_embedded_url_credentials() {
    for endpoint in [
        "https://127.0.0.1/v1",
        "http://routable.invalid/v1",
        "http://user:synthetic@127.0.0.1/v1",
    ] {
        let root = support::profile("native-operator-refusal");
        let values = HashMap::from([
            ("CODEVALANCHE_NATIVE_ROUTES_FN4".to_string(), "1".into()),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                root.path().join("profile").to_string_lossy().into(),
            ),
            (
                "CODEVALANCHE_NATIVE_FN4_HOME_DIR".into(),
                root.path().join("home").to_string_lossy().into(),
            ),
            ("CODEVALANCHE_VOICE_LOCAL_ENDPOINT".into(), endpoint.into()),
        ]);
        let refs = values
            .iter()
            .map(|(k, v): (&String, &String)| (k.as_str(), v.as_str()))
            .collect();
        let row = native_route_extensions::REGISTERED
            .iter()
            .find(|r| r.name == "fn4")
            .unwrap();
        let handler = (row.build)(&refs).unwrap();
        let session = AdmittedSession {
            tenant_id: "local-dev".into(),
            user_id: "local-user".into(),
            provider: "codevalanche-desktop".into(),
            source: SessionSource::LocalDev,
            jti: "fixture".into(),
            issued_at_ms: 0,
            expires_at_ms: i64::MAX,
            source_version: None,
            account_subject: None,
        };
        let (status, answer) = send(
            handler.as_ref(),
            &session,
            "GET",
            "/api/codevalanche-desktop/voice/transcribe?route=local&fallback=0&modelId=fixture",
            &json!(null),
        );
        assert_eq!(status, 200);
        assert_eq!(answer["available"], false, "{endpoint}: {answer}");
    }
}
