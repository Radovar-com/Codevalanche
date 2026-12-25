use codevalanche_browser_consent::*;
use serde_json::{json, Value};
use std::{
    fs, thread,
    time::{Duration, Instant},
};

fn input() -> RequestInput {
    let mut input = RequestInput::new(
        "download",
        "synthetic",
        "https://example.test",
        "https://example.test/file",
    );
    input.filename = Some(" f.txt ".into());
    input.default_directory = Some(" C:\\synthetic ".into());
    input.run_key = Some("fixture-run".into());
    input.now_ms = Some(1793188800000);
    input
}
fn body(answer: BrowserAnswer) -> Value {
    serde_json::from_slice(&answer.body).unwrap()
}
fn post(store: &ConsentStore, id: &str, decision: &str, profile: &ProfileContext) -> BrowserAnswer {
    store.route(
        "POST",
        &[],
        &serde_json::to_vec(&json!({"requestId": id, "decision": decision})).unwrap(),
        profile,
    )
}

#[test]
fn registry_preserves_wire_shape_cursor_filter_and_user_answer() {
    let store = ConsentStore::new();
    let before = store.cursor();
    let mut i = input();
    i.cancel = Some(CancellationToken::new());
    let ticket = store.request(i);
    let mut actual = serde_json::to_value(&ticket.request).unwrap();
    actual["id"] = json!("ID");
    assert_eq!(
        actual,
        json!({"id":"ID","kind":"download","workspaceId":"synthetic","origin":"https://example.test","url":"https://example.test/file","filename":"f.txt","requestedAt":"2026-10-28T12:00:00.000Z","expiresAt":null,"askWhereToSave":false,"defaultDirectory":"C:\\synthetic","runKey":"fixture-run"})
    );
    assert_ne!(before, store.cursor());
    assert!(store.list(Some("other")).is_empty());
    assert_eq!(store.list(Some("synthetic")).len(), 1);
    store
        .decide(&ticket.request.id, "allow_once", Some(" C:\\saved "))
        .unwrap();
    assert_eq!(
        serde_json::to_value(ticket.wait()).unwrap(),
        json!({"decision":"allow_once","saveDirectory":"C:\\saved","answeredBy":"user"})
    );
    assert_eq!(
        store.late_reason(&ticket.request.id).as_deref(),
        Some("not_waiting")
    );
}

#[test]
fn timeout_run_cancellation_flood_and_late_reason_bounds() {
    let store = ConsentStore::new();
    let mut i = input();
    i.timeout_ms = Some(5);
    let ticket = store.request(i);
    assert_eq!(ticket.wait().answered_by, "timeout");
    assert_eq!(
        store.late_reason(&ticket.request.id).as_deref(),
        Some("expired")
    );
    let token = CancellationToken::new();
    let mut i = input();
    i.cancel = Some(token.clone());
    let ticket = store.request(i);
    token.cancel();
    assert_eq!(ticket.wait().answered_by, "aborted");
    assert_eq!(
        store.late_reason(&ticket.request.id).as_deref(),
        Some("run_ended")
    );
    let mut tickets = vec![];
    for _ in 0..32 {
        let mut i = input();
        i.cancel = Some(CancellationToken::new());
        tickets.push(store.request(i));
    }
    assert_eq!(store.request(input()).wait().answered_by, "expired");
    assert_eq!(store.list(None).len(), 32);
    assert_eq!(store.cancel_run("fixture-run"), 32);
    for ticket in tickets {
        assert_eq!(ticket.wait().answered_by, "aborted");
    }
    let first = store.request(input());
    store.cancel(&first.request.id);
    for _ in 0..64 {
        let ticket = store.request(input());
        store.cancel(&ticket.request.id);
    }
    assert_eq!(store.late_reason(&first.request.id), None);
}

#[test]
fn held_get_observes_changes_and_abort_without_settling_questions() {
    let store = ConsentStore::new();
    let clone = store.clone();
    let cursor = store.cursor();
    let waiter = thread::spawn(move || {
        clone.route(
            "GET",
            &[("after".into(), cursor), ("waitMs".into(), "25000".into())],
            &[],
            &ProfileContext::unavailable(),
        )
    });
    thread::sleep(Duration::from_millis(20));
    let ticket = store.request(input());
    let held = body(waiter.join().unwrap());
    assert_eq!(held["requests"][0]["id"], ticket.request.id);
    assert_eq!(held["cursor"], store.cursor());
    let clone = store.clone();
    let cursor = store.cursor();
    let cancel = CancellationToken::new();
    let other = cancel.clone();
    let waiter = thread::spawn(move || {
        let started = Instant::now();
        clone.wait_for_change(Some(&cursor), 25000, Some(&other));
        started.elapsed()
    });
    thread::sleep(Duration::from_millis(20));
    cancel.cancel();
    assert!(waiter.join().unwrap() < Duration::from_secs(1));
    assert_eq!(store.list(None).len(), 1);
    store.cancel(&ticket.request.id);
}

#[test]
fn always_decision_persists_before_wakeup_and_keeps_unrelated_values() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let original = json!({"schemaVersion":"1.0.0","providers":[{"id":"synthetic","secretRef":"opaque-fixture-secret"}],"custom":{"path":"C:\\synthetic\\project","secret":"fixture-ONLY"},"browser":{"agentControlEnabled":false,"openWebsites":"allow","downloads":"ask","downloadDirectory":" C:\\synthetic ","siteOverrides":[{"origin":"https://EXAMPLE.test/a","openWebsites":"allow"}]}});
    fs::write(&path, serde_json::to_vec(&original).unwrap()).unwrap();
    let profile = ProfileContext::new(path.clone());
    let store = ConsentStore::new();
    let ticket = store.request(input());
    let clone_path = path.clone();
    let waiter = thread::spawn(move || {
        let answer = ticket.wait();
        let disk: Value = serde_json::from_slice(&fs::read(clone_path).unwrap()).unwrap();
        (answer, disk)
    });
    let id = store.list(None)[0].id.clone();
    let response = post(&store, &id, "allow_always", &profile);
    assert_eq!(response.status, 200);
    assert_eq!(body(response), json!({"ok":true,"remembered":true}));
    let (answer, disk) = waiter.join().unwrap();
    assert_eq!(answer.decision, "allow_always");
    assert_eq!(disk["custom"], original["custom"]);
    assert_eq!(disk["providers"], original["providers"]);
    // Maintainer's rule (15 Nov 2026, "browserul fără aprobare"): an older file's
    // Allow stays Allow (it no longer moves to Ask).
    assert_eq!(
        disk["browser"],
        json!({"webLinkDestination":"in_app","localLinkDestination":"in_app","showFullUrl":false,"annotationScreenshots":"always","downloadDirectory":"C:\\synthetic","askWhereToSaveDownloads":false,"openWebsites":"allow","downloads":"ask","siteOverrides":[{"origin":"https://example.test","openWebsites":"allow","downloads":"allow"}]})
    );
    assert!(!path.with_extension("json.write.lock").exists());
}

#[test]
fn failed_always_retains_pending_but_block_settles_and_corrupt_bytes_survive() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    fs::write(&path, b"{broken-secret-fixture").unwrap();
    let profile = ProfileContext::new(path.clone());
    let store = ConsentStore::new();
    let ticket = store.request(input());
    let refused = post(&store, &ticket.request.id, "allow_always", &profile);
    assert_eq!(refused.status, 409);
    assert_eq!(
        body(refused),
        json!({"ok":false,"error":"browser_consent_not_remembered"})
    );
    assert_eq!(store.list(None).len(), 1);
    assert_eq!(fs::read(&path).unwrap(), b"{broken-secret-fixture");
    assert_eq!(
        body(post(&store, &ticket.request.id, "block_always", &profile)),
        json!({"ok":true,"remembered":false})
    );
    assert_eq!(ticket.wait().decision, "block_always");
    let late = post(&store, &ticket.request.id, "allow_once", &profile);
    assert_eq!(late.status, 404);
    assert_eq!(
        body(late),
        json!({"ok":false,"error":"unknown_request","reason":"not_waiting"})
    );
}

#[test]
fn http_validation_matches_node_and_does_not_reflect_input() {
    let store = ConsentStore::new();
    let profile = ProfileContext::unavailable();
    assert_eq!(
        body(store.route("POST", &[], b"{", &profile)),
        json!({"ok":false,"error":"invalid_json"})
    );
    let bad = store.route("GET", &[("waitMs".into(), "-1".into())], &[], &profile);
    assert_eq!(bad.status, 400);
    assert_eq!(
        body(bad),
        json!({"ok":false,"error":"browser_consent_query_invalid","issues":[{"code":"invalid_format","path":["waitMs"],"message":"Invalid string: must match pattern /^\\d{1,9}$/u"}]})
    );
    let bad = post(&store, "x", "junk", &profile);
    assert_eq!(
        bad.headers,
        vec![("content-type".into(), "application/json".into())]
    );
    assert_eq!(
        body(bad),
        json!({"ok":false,"error":"request_id_and_decision_required","issues":[{"code":"invalid_enum_value","path":["decision"],"message":"Invalid enum value. Expected 'allow_once' | 'allow_always' | 'block_once' | 'block_always'."}]})
    );
    assert_eq!(
        [
            None,
            Some(""),
            Some("-1"),
            Some("1.0"),
            Some(" 3"),
            Some("1000000000"),
            Some("100"),
            Some("999999999")
        ]
        .map(read_hold_ms),
        [0, 0, 0, 0, 0, 0, 100, 25000]
    );
}

#[test]
fn concurrent_fresh_locked_updates_do_not_lose_site_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    fs::write(
        &path,
        b"{\"schemaVersion\":\"1.0.0\",\"providers\":[],\"other\":\"retained\"}",
    )
    .unwrap();
    let mut workers = vec![];
    for index in 0..8 {
        let profile = ProfileContext::new(path.clone());
        workers.push(thread::spawn(move || {
            let store = ConsentStore::new();
            let mut i = input();
            i.origin = format!("https://site-{index}.test");
            let ticket = store.request(i);
            assert_eq!(
                post(&store, &ticket.request.id, "block_always", &profile).status,
                200
            );
        }));
    }
    for worker in workers {
        worker.join().unwrap();
    }
    let disk: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(disk["other"], "retained");
    assert_eq!(
        disk["browser"]["siteOverrides"].as_array().unwrap().len(),
        8
    );
}

#[test]
fn abort_is_synchronous_and_cannot_be_overtaken_by_allow() {
    let store = ConsentStore::new();
    let token = CancellationToken::new();
    let mut i = input();
    i.cancel = Some(token.clone());
    let ticket = store.request(i);
    token.cancel();
    assert!(store
        .decide(&ticket.request.id, "allow_once", None)
        .is_err());
    assert_eq!(ticket.try_answer().unwrap().answered_by, "aborted");
    assert!(store.list(None).is_empty());
}

#[test]
fn remembering_browser_consent_preserves_unrelated_browser_fields() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let document = json!({
        "schemaVersion": "1.0.0",
        "providers": [],
        "browser": {"openWebsites": "ask", "futureBrowserPreference": {"keep": 42}}
    });
    fs::write(&path, document.to_string()).unwrap();
    let profile = ProfileContext::new(path.clone());
    let store = ConsentStore::new();
    let ticket = store.request(input());

    assert_eq!(post(&store, &ticket.request.id, "allow_always", &profile).status, 200);
    let stored: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(stored["browser"]["openWebsites"], "ask");
    assert_eq!(stored["browser"]["futureBrowserPreference"], json!({"keep": 42}));
    assert_eq!(stored["browser"]["siteOverrides"][0]["downloads"], "allow");
}

#[test]
fn explicit_first_run_authority_is_required_and_failed_publication_keeps_pending() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = ConsentStore::new();
    let ticket = store.request(input());
    let mut profile = ProfileContext::new(path.clone());
    assert_eq!(
        post(&store, &ticket.request.id, "allow_always", &profile).status,
        409
    );
    assert!(!path.exists());
    profile.first_run_settings =
        Some(json!({"schemaVersion":"1.0.0","providers":[],"extra":"keep"}));
    fs::create_dir(&path).unwrap();
    assert_eq!(
        post(&store, &ticket.request.id, "allow_always", &profile).status,
        409
    );
    assert_eq!(store.list(None).len(), 1);
    assert!(ticket.try_answer().is_none());
    fs::remove_dir(&path).unwrap();
    fs::create_dir(dir.path().join(".tmp-private")).unwrap();
    assert_eq!(
        body(post(&store, &ticket.request.id, "allow_always", &profile)),
        json!({"ok":true,"remembered":true})
    );
    assert_eq!(ticket.wait().decision, "allow_always");
    let disk: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(disk["extra"], "keep");
    assert_eq!(
        fs::read_dir(dir.path().join(".tmp-private"))
            .unwrap()
            .count(),
        0
    );
}

#[test]
fn pre_aborted_request_is_not_registered_and_new_store_reconciles_old_cursor() {
    let store = ConsentStore::new();
    let initial = store.cursor();
    let token = CancellationToken::new();
    token.cancel();
    let mut i = input();
    i.cancel = Some(token);
    let ticket = store.request(i);
    assert_eq!(ticket.wait().answered_by, "aborted");
    assert_eq!(store.cursor(), initial);
    assert_eq!(store.late_reason(&ticket.request.id), None);
    let other = ConsentStore::new();
    let started = Instant::now();
    other.wait_for_change(Some(&initial), 25000, None);
    assert!(started.elapsed() < Duration::from_millis(100));
}

#[test]
fn an_always_answer_the_full_site_list_cannot_hold_is_not_reported_as_remembered() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let rows: Vec<Value> = (0..200)
        .map(|index| json!({"origin":format!("https://site-{index}.test"),"openWebsites":"allow","downloads":"inherit"}))
        .collect();
    let full = json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask","siteOverrides":rows}});
    fs::write(&path, serde_json::to_vec(&full).unwrap()).unwrap();
    let profile = ProfileContext::new(path.clone());
    let store = ConsentStore::new();
    let ticket = store.request(input());

    let refused = post(&store, &ticket.request.id, "allow_always", &profile);
    assert_eq!(refused.status, 409);
    assert_eq!(
        body(refused),
        json!({"ok":false,"error":"browser_consent_not_remembered"})
    );
    assert_eq!(store.list(None).len(), 1, "nothing was allowed yet");
    assert_eq!(
        body(post(&store, &ticket.request.id, "block_always", &profile)),
        json!({"ok":true,"remembered":false})
    );
    assert_eq!(ticket.wait().decision, "block_always");
    let disk: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(disk["browser"], full["browser"]);

    // A site that is already on the full list still takes a new answer.
    let mut known = input();
    known.origin = "https://site-7.test".into();
    let ticket = store.request(known);
    assert_eq!(
        body(post(&store, &ticket.request.id, "block_always", &profile)),
        json!({"ok":true,"remembered":true})
    );
}

#[test]
fn remembered_overrides_bound_200_and_apply_origin_and_kind_independently() {
    let mut raw = json!({"openWebsites":"ask","downloads":"block","siteOverrides":[]});
    for index in 0..200 {
        raw = remember_site_decision(
            &raw,
            &format!("https://site-{index}.test/path"),
            "openWebsites",
            "allow",
        );
    }
    raw = remember_site_decision(&raw, "https://new-site.test", "downloads", "allow");
    assert_eq!(raw["siteOverrides"].as_array().unwrap().len(), 200);
    assert_eq!(
        resolve_site_consent(&raw, "downloads", Some("https://new-site.test")),
        "block"
    );
    assert_eq!(
        resolve_site_consent(&raw, "openWebsites", Some("https://SITE-1.test/path")),
        "allow"
    );
    assert_eq!(
        resolve_site_consent(&raw, "downloads", Some("https://SITE-1.test/path")),
        "block"
    );
    raw = remember_site_decision(&raw, "https://site-1.test", "downloads", "allow");
    assert_eq!(
        resolve_site_consent(&raw, "downloads", Some("https://site-1.test")),
        "allow"
    );
    raw = remember_site_decision(&raw, "https://site-1.test", "openWebsites", "inherit");
    assert_eq!(
        resolve_site_consent(&raw, "downloads", Some("https://site-1.test")),
        "allow"
    );
}

#[test]
fn next_automatic_head_options_and_unsupported_methods_are_preserved() {
    let store = ConsentStore::new();
    let profile = ProfileContext::unavailable();
    let head = store.route("HEAD", &[], &[], &profile);
    assert_eq!(head.status, 200);
    assert!(head.body.is_empty());
    assert_eq!(
        head.headers,
        vec![("content-type".into(), "application/json".into())]
    );
    let options = store.route("OPTIONS", &[], &[], &profile);
    assert_eq!(options.status, 204);
    assert_eq!(
        options.headers,
        vec![("allow".into(), "GET, HEAD, OPTIONS, POST".into())]
    );
    assert!(options.body.is_empty());
    let delete = store.route("DELETE", &[], &[], &profile);
    assert_eq!(delete.status, 405);
    assert!(delete.headers.is_empty());
    assert!(delete.body.is_empty());
}

#[test]
fn unknown_utf16_object_keys_and_values_do_not_poison_consent_post() {
    let store = ConsentStore::new();
    let answer=store.route("POST",&[],br#"{"requestId":"unknown","decision":"allow_once","\ud800":{"nested":"\udfff"},"extra":"\ud800"}"#,&ProfileContext::unavailable());
    assert_eq!(answer.status, 404);
    assert_eq!(body(answer), json!({"ok":false,"error":"unknown_request"}));
}
#[test]
fn known_utf16_save_directory_remains_lossless_in_the_consent_answer() {
    let store = ConsentStore::new();
    let ticket = store.request(input());
    let raw = format!(
        r#"{{"requestId":"{}","decision":"allow_once","saveDirectory":"  C:\\synthetic\\\ud800  "}}"#,
        ticket.request.id
    );
    assert_eq!(
        store
            .route("POST", &[], raw.as_bytes(), &ProfileContext::unavailable())
            .status,
        200
    );
    let answer = ticket.wait();
    let wire = serde_json::to_string(&answer).unwrap();
    assert!(wire.contains("\\ud800"));
    assert!(!wire.contains('\u{fffd}'));
}

#[test]
fn remembering_browser_decision_preserves_unknown_raw_profile_keys_labels_and_paths() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("settings.json");
    let raw = r#"{"schemaVersion":"1.0.0","providers":[],"\ud800":{"label":"\udfff"},"browser":{"downloadDirectory":"C:\\synthetic\\\ud800","openWebsites":"ask","downloads":"ask"}}"#;
    fs::write(&file, raw).unwrap();
    let profile = ProfileContext::new(file.clone());
    let store = ConsentStore::new();
    let ticket = store.request(input());
    assert_eq!(
        post(&store, &ticket.request.id, "allow_always", &profile).status,
        200
    );
    let persisted = fs::read_to_string(file).unwrap();
    assert!(persisted.contains("  \"\\ud800\": {\n    \"label\": \"\\udfff\"\n  }"));
    assert!(persisted.contains(r#"C:\\synthetic\\\ud800"#));
    assert_eq!(ticket.wait().decision, "allow_always");
}

#[test]
fn explicit_absolute_settings_file_may_use_a_custom_basename() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("custom-file.json");
    fs::write(
        &file,
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
            .to_string(),
    )
    .unwrap();
    let profile = ProfileContext::new(file.clone());
    let store = ConsentStore::new();
    let ticket = store.request(input());
    assert_eq!(
        post(&store, &ticket.request.id, "allow_always", &profile).status,
        200
    );
    assert_eq!(ticket.wait().decision, "allow_always");
    assert!(fs::read_to_string(file)
        .unwrap()
        .contains("https://example.test"));
}

#[test]
fn fractional_timeout_uses_date_timeclip_and_overflow_timer_uses_node_clamp() {
    let store = ConsentStore::new();
    let mut request = input();
    request.cancel = Some(CancellationToken::default());
    request.timeout_ms_f64 = Some(99.5);
    let ticket = store.request(request);
    assert_eq!(
        ticket.request.expires_at.as_deref(),
        Some("2026-10-28T12:00:00.099Z")
    );
    assert_eq!(ticket.wait().answered_by, "timeout");
    let mut request = input();
    request.cancel = Some(CancellationToken::default());
    request.timeout_ms_f64 = Some(2147483648.0);
    let started = Instant::now();
    let ticket = store.request(request);
    assert_eq!(ticket.wait().answered_by, "timeout");
    assert!(started.elapsed() < Duration::from_secs(1));
}

/// 23 Dec 2026: the app tells the page of a question the moment it is asked and of its answer,
/// so the page holds no connection open to wait for either.
#[test]
fn every_change_of_the_pending_list_is_told_once() {
    let store = ConsentStore::new();
    let told = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = told.clone();
    store.on_change(move || {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });
    let seen = || told.load(std::sync::atomic::Ordering::SeqCst);
    let ticket = store.request(RequestInput::new("open", "workspace", "https://example.com", "https://example.com/"));
    assert_eq!(seen(), 1, "a question asked");
    assert!(store.cancel(&ticket.request.id));
    assert_eq!(seen(), 2, "a question gone");
    assert!(!store.cancel(&ticket.request.id));
    assert_eq!(seen(), 2, "nothing changed");
}
