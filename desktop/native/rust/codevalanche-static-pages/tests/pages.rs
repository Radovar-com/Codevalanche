use codevalanche_static_pages::{StaticStudio, StudioMessageContract};
use http::{HeaderMap, Method};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;

#[test]
fn native_vitrina_never_serves_the_development_gallery() {
    let root = fixture();
    let app = StaticStudio::load(root.path()).unwrap();
    for path in ["/vitrina", "/vitrina/media.webm", "/studio/vitrina", "/studio/vitrina/", "/studio/vitrina.html", "/studio/vitrina.txt"] {
        let uri = path.parse().unwrap();
        assert!(app.handles(&Method::GET, &uri));
        let answer = app.answer(&Method::GET, &uri, &HeaderMap::new()).unwrap();
        assert_eq!(answer.status, 404, "{path}");
    }
    let uri = "/studio/vitrina?from=settings".parse().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("rsc", "1".parse().unwrap());
    let answer = app.answer(&Method::GET, &uri, &headers).unwrap();
    assert_eq!(answer.status, 404);
    assert_eq!(answer.body, b"flight:/404");
}

fn fixture() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    let mut documents = serde_json::Map::new();
    let mut assets = serde_json::Map::new();
    for (route, file) in [
        ("/", "index.html"),
        ("/studio", "studio.html"),
        ("/account", "account.html"),
        ("/studio/settings", "studio/settings.html"),
        ("/studio/quick-ask", "studio/quick-ask.html"),
        ("/studio/computer-use-pip", "studio/computer-use-pip.html"),
        ("/studio/computer-use-bar", "studio/computer-use-bar.html"),
        ("/studio/computer-use-glow", "studio/computer-use-glow.html"),
        ("/internal/design-tokens", "internal/design-tokens.html"),
        ("/404", "404.html"),
    ] {
        let body = format!("<html>{route}</html>");
        fs::create_dir_all(root.path().join(file).parent().unwrap()).unwrap();
        fs::write(root.path().join(file), &body).unwrap();
        documents.insert(route.into(), json!({"file":file,"sha256":format!("{:x}",Sha256::digest(body.as_bytes())),
            "scriptSrc":["'self'"],"contentSecurityPolicy":include_str!("../../../../src-tauri/src/proxy/studio_static_policy.txt").trim().replace("@SCRIPT_SOURCES@","'self' 'wasm-unsafe-eval'"),
            "status":if route.starts_with("/internal/") || route=="/404" {404} else {200}}));
        let flight = file.replace(".html", ".txt");
        fs::write(root.path().join(&flight), format!("flight:{route}")).unwrap();
        assets.insert(format!("/{flight}"), json!({"file":flight,"sha256":format!("{:x}",Sha256::digest(format!("flight:{route}").as_bytes())),"contentType":"text/x-component; charset=utf-8"}));
    }
    let manifest = json!({"schemaVersion":1,"entrypoint":"/studio.html","documents":documents,"assets":assets});
    fs::write(
        root.path().join("studio-static-manifest.json"),
        manifest.to_string(),
    )
    .unwrap();
    root
}

#[test]
fn serves_every_page_and_its_flight_without_a_next_server() {
    let root = fixture();
    let app = StaticStudio::load(root.path()).expect("complete application manifest is accepted");
    for route in [
        "/",
        "/studio",
        "/account",
        "/studio/settings",
        "/studio/quick-ask",
        "/studio/computer-use-pip",
        "/studio/computer-use-bar",
        "/studio/computer-use-glow",
        "/internal/design-tokens",
    ] {
        let uri = format!("{route}?workspaceId=fixture").parse().unwrap();
        assert!(app.handles(&Method::GET, &uri));
        let answer = app.answer(&Method::GET, &uri, &HeaderMap::new()).unwrap();
        assert_eq!(answer.body, format!("<html>{route}</html>").as_bytes());
        assert_eq!(
            answer.status,
            if route.starts_with("/internal/") {
                404
            } else {
                200
            }
        );
        let mut headers = HeaderMap::new();
        headers.insert("rsc", "1".parse().unwrap());
        let answer = app.answer(&Method::GET, &uri, &headers).unwrap();
        assert_eq!(answer.body, format!("flight:{route}").as_bytes());
        assert!(answer
            .headers
            .iter()
            .any(|(k, v)| k == "content-type" && v.starts_with("text/x-component")));
    }
}

#[test]
fn aliases_head_and_post_load_integrity_are_checked() {
    let root = fixture();
    let app = StaticStudio::load(root.path()).unwrap();
    for route in ["/account/", "/account.html"] {
        let answer = app
            .answer(&Method::HEAD, &route.parse().unwrap(), &HeaderMap::new())
            .unwrap();
        assert_eq!(answer.status, 308);
        assert!(answer.body.is_empty());
    }
    fs::write(root.path().join("account.html"), "injected").unwrap();
    assert_eq!(
        app.answer(
            &Method::GET,
            &"/account".parse().unwrap(),
            &HeaderMap::new()
        )
        .unwrap()
        .status,
        503
    );
}

#[test]
fn no_api_or_browser_remote_or_unknown_document_can_enter_manifest() {
    for route in [
        "/api/private",
        "/api",
        "/browser-remote",
        "/unowned",
        "//evil",
        "/%61ccount",
    ] {
        let root = fixture();
        let path = root.path().join("studio-static-manifest.json");
        let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        manifest["documents"][route] = manifest["documents"]["/account"].clone();
        fs::write(path, manifest.to_string()).unwrap();
        assert!(StaticStudio::load(root.path()).is_err(), "{route}");
    }
}

#[test]
fn unrelated_subpage_queries_are_not_studio_tab_selection() {
    let root = fixture();
    let app = StaticStudio::load(root.path()).unwrap();
    for route in [
        "/studio/quick-ask?tab=anything",
        "/studio/computer-use-pip?tab=anything",
    ] {
        assert_eq!(
            app.answer(&Method::GET, &route.parse().unwrap(), &HeaderMap::new())
                .unwrap()
                .status,
            200
        );
    }
}

#[test]
fn missing_flight_fails_closed_instead_of_falling_through_to_node() {
    let root = fixture();
    let path = root.path().join("studio-static-manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    manifest["assets"]
        .as_object_mut()
        .unwrap()
        .remove("/account.txt");
    fs::write(path, manifest.to_string()).unwrap();
    let app = StaticStudio::load(root.path()).unwrap();
    let direct = "/account.txt".parse().unwrap();
    assert!(
        app.handles(&Method::GET, &direct),
        "the proxy must claim a missing known Flight file"
    );
    assert_eq!(
        app.answer(&Method::GET, &direct, &HeaderMap::new())
            .unwrap()
            .status,
        503
    );
    let mut headers = HeaderMap::new();
    headers.insert("rsc", "1".parse().unwrap());
    assert_eq!(
        app.answer(&Method::GET, &"/account".parse().unwrap(), &headers)
            .expect("no server fallback")
            .status,
        503
    );
}

fn segment_fixture(root: &std::path::Path, url: &str, body: &str) {
    let relative = url.trim_start_matches('/');
    fs::create_dir_all(root.join(relative).parent().unwrap()).unwrap();
    fs::write(root.join(relative), body).unwrap();
    let path = root.join("studio-static-manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    manifest["assets"][url] = json!({"file":relative,"sha256":format!("{:x}",Sha256::digest(body.as_bytes())),"contentType":"text/x-component; charset=utf-8"});
    fs::write(path, manifest.to_string()).unwrap();
}

#[test]
fn next_segment_payloads_observe_the_owning_page_guards() {
    let root = fixture();
    for url in [
        "/studio/quick-ask/__next._full.txt",
        "/studio/quick-ask/__next.studio/quick-ask/__PAGE__.txt",
        "/studio/__next._full.txt",
    ] {
        segment_fixture(root.path(), url, "enabled-page-flight");
    }
    let app = StaticStudio::load(root.path()).unwrap();
    app.set_quick_ask_enabled(false);
    for url in [
        "/studio/quick-ask/__next._full.txt",
        "/studio/quick-ask/__next.studio/quick-ask/__PAGE__.txt",
        "/studio/__next._full.txt?tab=bad",
    ] {
        let uri = url.parse().unwrap();
        assert!(app.handles(&Method::GET, &uri));
        let answer = app.answer(&Method::GET, &uri, &HeaderMap::new()).unwrap();
        assert_eq!(answer.status, 404, "{url}");
        assert_ne!(answer.body, b"enabled-page-flight", "{url}");
    }
    assert!(app.handles(
        &Method::GET,
        &"/account/__next._missing.txt".parse().unwrap()
    ));
    assert_eq!(
        app.answer(
            &Method::GET,
            &"/account/__next._missing.txt".parse().unwrap(),
            &HeaderMap::new()
        )
        .unwrap()
        .status,
        503
    );
}

#[test]
fn duplicate_studio_tab_values_match_next_array_refusal() {
    let root = fixture();
    let app = StaticStudio::load(root.path()).unwrap();
    for query in [
        "tab=code&tab=preview",
        "%74ab=code&tab=preview",
        "tab=&tab=",
    ] {
        assert_eq!(
            app.answer(
                &Method::GET,
                &format!("/studio?{query}").parse().unwrap(),
                &HeaderMap::new()
            )
            .unwrap()
            .status,
            404
        );
    }
}

#[test]
fn aliases_redirect_before_hydration_and_preserve_queries() {
    let root = fixture();
    let app = StaticStudio::load(root.path()).unwrap();
    for url in [
        "/studio/?workspaceId=fixture",
        "/studio.html?workspaceId=fixture",
    ] {
        let answer = app
            .answer(&Method::GET, &url.parse().unwrap(), &HeaderMap::new())
            .unwrap();
        assert_eq!(answer.status, 308);
        assert!(answer
            .headers
            .iter()
            .any(|(k, v)| k == "location" && v == "/studio?workspaceId=fixture"));
        assert!(answer.body.is_empty());
    }
}

#[test]
fn signed_feature_owner_can_disable_quick_ask_without_rebuilding_export() {
    let root = fixture();
    let app = StaticStudio::load(root.path()).unwrap();
    app.set_quick_ask_enabled(false);
    let uri = "/studio/quick-ask".parse().unwrap();
    let answer = app.answer(&Method::GET, &uri, &HeaderMap::new()).unwrap();
    assert_eq!(answer.status, 404);
    assert_eq!(answer.body, b"<html>/404</html>");
    app.set_quick_ask_enabled(true);
    assert_eq!(
        app.answer(&Method::GET, &uri, &HeaderMap::new())
            .unwrap()
            .status,
        200
    );
}

const CONTRACT_HEADER: &str = "x-codevalanche-message-contract";
const FINGERPRINT_HEADER: &str = "x-codevalanche-message-contract-fingerprint";
const CONTRACT_METADATA: &str = "/api/codevalanche-desktop/agent/message-contract";
const CONTRACT_REFUSAL: &str = "Fixture restart copy.";

fn embedded_contract() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../lib/generated/contracts/agent-message/manifest.json"
    ))
    .unwrap()
}

fn contract_headers(revision: u32, fingerprint: Option<&str>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(CONTRACT_HEADER, revision.to_string().parse().unwrap());
    if let Some(fingerprint) = fingerprint {
        headers.insert(FINGERPRINT_HEADER, fingerprint.parse().unwrap());
    }
    headers
}

#[test]
fn message_contract_historical_revision_1_without_fingerprint() {
    let root = fixture();
    let path = root.path().join("studio-static-manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let embedded = embedded_contract();
    let historical_wire = embedded["revision"] == 1
        && embedded["wireSha256"] == embedded["legacyRevision1WireSha256"];
    let studio = "/studio".parse().unwrap();
    let metadata = CONTRACT_METADATA.parse().unwrap();
    let headers = contract_headers(1, None);

    for revision in [Value::Null, json!(2), json!("1"), json!(1)] {
        if revision.is_null() {
            manifest.as_object_mut().unwrap().remove("messageContractRevision");
        } else {
            manifest["messageContractRevision"] = revision.clone();
        }
        fs::write(&path, manifest.to_string()).unwrap();
        let engine = StudioMessageContract::new(1, "generation-a", CONTRACT_REFUSAL);
        let app = StaticStudio::load_for_shell(root.path(), engine).unwrap();
        assert!(app.handles(&Method::GET, &studio));
        assert!(app.handles(&Method::GET, &metadata));
        let document = app.answer(&Method::GET, &studio, &HeaderMap::new()).unwrap();
        let response = app.answer(&Method::GET, &metadata, &headers).unwrap();
        if revision == 1 && historical_wire {
            assert_eq!(document.status, 200);
            assert_eq!(document.body, b"<html>/studio</html>");
            assert_eq!(response.status, 204);
            assert!(response.headers.iter().any(|(name, value)| {
                name == CONTRACT_HEADER && value == "1.generation-a"
            }));
        } else {
            assert_eq!(document.status, 409);
            assert_eq!(document.body, CONTRACT_REFUSAL.as_bytes());
            assert_eq!(response.status, 409);
            assert!(response.headers.iter().all(|(name, _)| name != CONTRACT_HEADER));
        }
        assert!(response.headers.iter().any(|(name, value)| {
            name == "cache-control" && value == "no-store"
        }));
    }
}

#[test]
fn message_contract_current_fingerprint_and_crossed_revisions() {
    let root = fixture();
    let path = root.path().join("studio-static-manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let embedded = embedded_contract();
    let revision = u32::try_from(embedded["revision"].as_u64().unwrap()).unwrap();
    let fingerprint = embedded["wireSha256"].as_str().unwrap();
    assert_eq!(fingerprint.len(), 64);
    let wrong_fingerprint = "0000000000000000000000000000000000000000000000000000000000000000";
    assert_ne!(wrong_fingerprint, fingerprint);
    let other_revision = if revision == 1 { 2 } else { 1 };
    let legacy_wire = revision == 1 && embedded["wireSha256"] == embedded["legacyRevision1WireSha256"];
    let studio = "/studio".parse().unwrap();
    let account = "/account".parse().unwrap();
    let metadata = CONTRACT_METADATA.parse().unwrap();

    manifest["messageContractRevision"] = json!(revision);
    manifest["messageContractFingerprint"] = json!(fingerprint);
    fs::write(&path, manifest.to_string()).unwrap();
    let engine = |generation| StudioMessageContract::new(revision, generation, CONTRACT_REFUSAL);
    let app = StaticStudio::load_for_shell(root.path(), engine("generation-a")).unwrap();
    assert_eq!(app.answer(&Method::GET, &studio, &HeaderMap::new()).unwrap().status, 200);

    for (requested_revision, hash, expected_status) in [
        (revision, Some(fingerprint), 204),
        (revision, None, if legacy_wire { 204 } else { 409 }),
        (revision, Some(wrong_fingerprint), 409),
        (other_revision, Some(fingerprint), 409),
    ] {
        let headers = contract_headers(requested_revision, hash);
        let answer = app.answer(&Method::GET, &metadata, &headers).unwrap();
        assert_eq!(answer.status, expected_status, "revision {requested_revision}, fingerprint {hash:?}");
        if expected_status == 204 {
            let marker = format!("{revision}.generation-a");
            assert!(answer.headers.iter().any(|(name, value)| name == CONTRACT_HEADER && value == &marker));
            assert!(answer.headers.iter().any(|(name, value)| name == FINGERPRINT_HEADER && value == fingerprint));
            assert!(engine("generation-a").accepts(Some(&marker)));
            assert!(!engine("generation-b").accepts(Some(&marker)));
        } else {
            assert!(answer.headers.iter().all(|(name, _)| name != CONTRACT_HEADER));
        }
    }
    assert_eq!(app.answer(&Method::GET, &metadata, &HeaderMap::new()).unwrap().status, 409);

    for (window_revision, hash, expected_status) in [
        (revision, Some(wrong_fingerprint), 409),
        (revision, None, if legacy_wire { 200 } else { 409 }),
        (other_revision, Some(fingerprint), 409),
    ] {
        manifest["messageContractRevision"] = json!(window_revision);
        match hash {
            Some(value) => manifest["messageContractFingerprint"] = json!(value),
            None => { manifest.as_object_mut().unwrap().remove("messageContractFingerprint"); }
        }
        fs::write(&path, manifest.to_string()).unwrap();
        let app = StaticStudio::load_for_shell(root.path(), engine("generation-b")).unwrap();
        let document = app.answer(&Method::GET, &studio, &HeaderMap::new()).unwrap();
        assert_eq!(document.status, expected_status, "revision {window_revision}, fingerprint {hash:?}");
        if expected_status == 409 {
            assert_eq!(document.body, CONTRACT_REFUSAL.as_bytes());
            let handshake = app.answer(&Method::GET, &metadata, &contract_headers(revision, Some(fingerprint))).unwrap();
            assert_eq!(handshake.status, 409);
        }
        assert_eq!(app.answer(&Method::GET, &account, &HeaderMap::new()).unwrap().status, 200);
    }
}

#[test]
fn f6_send_and_previous_start_windows_cannot_use_each_others_engine() {
    let root = fixture();
    let path = root.path().join("studio-static-manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let metadata = "/api/codevalanche-desktop/agent/message-contract".parse().unwrap();
    for (engine, window) in [(2, 1), (1, 2)] {
        manifest["messageContractRevision"] = json!(engine);
        fs::write(&path, manifest.to_string()).unwrap();
        let native = StudioMessageContract::new(engine, "generation", "fixture-incompatible");
        assert!(!native.accepts(Some(&format!("{window}.generation"))));
        let app = StaticStudio::load_for_shell(root.path(), native).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-codevalanche-message-contract", window.to_string().parse().unwrap());
        let answer = app.answer(&Method::GET, &metadata, &headers).unwrap();
        assert_eq!(answer.status, 409);
        assert!(answer.headers.iter().all(|(key, _)| key != "x-codevalanche-message-contract"));
    }
}
