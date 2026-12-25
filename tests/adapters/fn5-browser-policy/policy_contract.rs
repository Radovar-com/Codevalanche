use super::*;
use serde_json::json;
use std::{
    fs,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
fn fixture() -> (tempfile::TempDir, Arc<BrowserAuthority>) {
    let dir = tempfile::tempdir().unwrap();
    let profile = ProfileContext::new(dir.path().join("settings.json"));
    let environment = HashMap::from([
        (
            "CODEVALANCHE_DESKTOP_BROWSER_WORKING_DIRECTORY".into(),
            dir.path()
                .join("node-working-directory")
                .display()
                .to_string(),
        ),
        ("HOME".into(), dir.path().join("home").display().to_string()),
        (
            "USERPROFILE".into(),
            dir.path().join("home").display().to_string(),
        ),
    ]);
    let authority = Arc::new(BrowserAuthority {
        profile,
        settings: SettingsStore::new(SettingsEnvironment::explicit(dir.path().join("settings.json"))),
        environment,
        consents: ConsentStore::new(),
        granted_origins: Mutex::new(HashMap::new()),
        run_cancellations: Mutex::new(HashMap::new()),
        open_requests: Mutex::new(HashMap::new()),
    });
    (dir, authority)
}
fn settings(a: &BrowserAuthority, browser: Value) {
    fs::write(
        a.profile.settings_path.as_ref().unwrap(),
        json!({"browser":browser,"schemaVersion":"1.0.0","providers":[]}).to_string(),
    )
    .unwrap();
}
fn request(user: &str) -> BrowserRequest {
    BrowserRequest {
        method: "POST".into(),
        path: "/api/codevalanche-desktop/browser/preview".into(),
        query: vec![],
        headers: vec![],
        body: vec![],
        subject: BrowserSubject {
            tenant_id: "fixture-tenant".into(),
            user_id: user.into(),
            roles: vec!["owner".into()],
            disabled_actions: vec![],
        },
        app_origin: "http://127.0.0.1:12345".into(),
    }
}
fn input() -> Value {
    json!({"workspaceId":"fixture-workspace","sessionKey":"fixture-session","runKey":"fixture-run","runBoundLifetime":true,"url":"https://example.test/private?fixture=secret"})
}
fn body(a: BrowserAnswer) -> Value {
    serde_json::from_slice(&a.body).unwrap()
}
fn until(check: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !check() {
        assert!(Instant::now() < deadline, "fixture timeout");
        thread::sleep(Duration::from_millis(5));
    }
}
#[test]
fn fresh_settings_override_grants_and_ignore_model_settings() {
    let (_dir, a) = fixture();
    let r = request("user-a");
    settings(&a, json!({"openWebsites":"allow"}));
    assert_eq!(
        a.may_open(&r, &input(), &BrowserCancellation::default())
            .unwrap(),
        json!({"origin":"https://example.test","grantedBy":"settings: opening websites = allow"})
    );
    assert_eq!(
        a.may_open(&r, &input(), &BrowserCancellation::default())
            .unwrap()["grantedBy"],
        "granted earlier in this run"
    );
    settings(&a, json!({"openWebsites":"block"}));
    let mut i = input();
    i["settings"] = json!({"openWebsites":"allow"});
    let refused = body(
        a.may_open(&r, &i, &BrowserCancellation::default())
            .unwrap_err(),
    );
    assert_eq!(refused["code"], "browser_open_site_blocked");
    assert_eq!(refused["error"],"Opening https://example.test is blocked by Settings > Browser (Opening websites: Block, or a remembered answer for this site).");
}
#[test]
fn prepare_survives_http_completion_binds_identity_and_waits_same_store() {
    let (_dir, a) = fixture();
    settings(&a, json!({"openWebsites":"ask"}));
    let r = request("user-a");
    let mut i = input();
    i["prepareOnly"] = json!(true);
    let prepare_cancel = BrowserCancellation::default();
    let pending = a.may_open(&r, &i, &prepare_cancel).unwrap();
    assert_eq!(pending["pending"], true);
    assert!(pending["timeoutMs"].is_null());
    prepare_cancel.cancel();
    let list: Value =
        serde_json::from_slice(&a.consents.route("GET", &[], &[], &a.profile).body).unwrap();
    assert_eq!(list["requests"][0]["id"], pending["requestId"]);
    assert!(list["requests"][0]["expiresAt"].is_null());
    i.as_object_mut().unwrap().remove("prepareOnly");
    i["requestId"] = pending["requestId"].clone();
    assert!(a
        .may_open(&request("user-b"), &i, &BrowserCancellation::default())
        .is_err());
    let id = pending["requestId"].as_str().unwrap();
    a.consents.decide(id, "allow_once", None).unwrap();
    let result = a.may_open(&r, &i, &BrowserCancellation::default()).unwrap();
    assert_eq!(result["grantedBy"], "prompt: allowed once");
    assert_eq!(
        result["consentEvents"][0]["step"],
        "browser.consent_answered"
    );
    assert_eq!(
        a.may_open(&r, &input(), &BrowserCancellation::default())
            .unwrap()["grantedBy"],
        "granted earlier in this run"
    );
    let other = a
        .may_open(
            &request("user-b"),
            &{
                let mut v = input();
                v["prepareOnly"] = json!(true);
                v
            },
            &BrowserCancellation::default(),
        )
        .unwrap();
    assert_eq!(other["pending"], true);
    for token in a.run_cancellations.lock().unwrap().values() {
        token.cancel();
    }
}
#[test]
fn run_and_wait_cancellation_close_the_exact_question() {
    let (_dir, a) = fixture();
    settings(&a, json!({"openWebsites":"ask"}));
    let mut i = input();
    i["prepareOnly"] = json!(true);
    let pending = a
        .may_open(&request("u"), &i, &BrowserCancellation::default())
        .unwrap();
    i.as_object_mut().unwrap().remove("prepareOnly");
    i["requestId"] = pending["requestId"].clone();
    let clone = a.clone();
    let wait_cancel = BrowserCancellation::default();
    let cancel = wait_cancel.clone();
    let waiting = thread::spawn(move || clone.may_open(&request("u"), &i, &wait_cancel));
    thread::sleep(Duration::from_millis(20));
    cancel.cancel();
    let refusal = body(waiting.join().unwrap().unwrap_err());
    assert_eq!(refusal["error"],"The run was stopped while the request to open https://example.test was waiting, so the site stays closed.");
    assert_eq!(
        refusal["consentEvents"][0]["details"]["answeredBy"],
        "aborted"
    );
    assert!(a.consents.list(None).is_empty());
}
#[test]
fn download_waits_on_shared_prompt_then_saves_unique_file_and_row() {
    let (dir, a) = fixture();
    let save = dir.path().join("save");
    fs::create_dir(&save).unwrap();
    fs::write(save.join("_a_b.txt"), "existing").unwrap();
    let source = dir.path().join("chromium-download");
    fs::write(&source, "synthetic bytes").unwrap();
    settings(
        &a,
        json!({"downloads":"ask","askWhereToSaveDownloads":true}),
    );
    let started = Instant::now();
    queue_download(
        &a,
        &request("u"),
        &input(),
        &json!({"url":"https://example.test/file","suggestedFilename":"../a:b.txt","filePath":source,"state":"completed","receivedBytes":15,"totalBytes":15}),
    );
    assert!(started.elapsed() < Duration::from_millis(100));
    until(|| a.consents.list(None).len() == 1);
    let pending = a.consents.list(None)[0].clone();
    assert_eq!(pending.kind, "download");
    assert_eq!(pending.filename, "_a_b.txt");
    assert!(pending.ask_where_to_save);
    assert!(pending.expires_at.is_none());
    assert_eq!(
        pending.default_directory,
        dir.path()
            .join("home")
            .join("Downloads")
            .display()
            .to_string()
    );
    assert!(source.exists());
    a.consents
        .decide(&pending.id, "allow_once", Some(save.to_str().unwrap()))
        .unwrap();
    until(|| codevalanche_browser_data::list_downloads(dir.path(), &json!({})).is_some_and(|rows| rows.len() == 1));
    let rows = serde_json::to_value(codevalanche_browser_data::list_downloads(
        dir.path(),
        &json!({}),
    ))
    .unwrap();
    assert_eq!(rows[0]["status"], "saved");
    assert_eq!(rows[0]["grantedBy"], "prompt: allowed once");
    assert_eq!(rows[0]["filename"], "_a_b.txt");
    assert_eq!(rows[0]["bytes"], 15);
    assert_eq!(
        fs::read_to_string(save.join("_a_b (1).txt")).unwrap(),
        "synthetic bytes"
    );
}
#[test]
fn cancelled_download_records_reason_and_does_not_publish_file() {
    let (dir, a) = fixture();
    settings(&a, json!({"downloads":"ask"}));
    let source = dir.path().join("chromium-download");
    fs::write(&source, "fixture").unwrap();
    queue_download(
        &a,
        &request("u"),
        &input(),
        &json!({"url":"https://example.test/file","suggestedFilename":"a.txt","filePath":source,"state":"completed"}),
    );
    until(|| a.consents.list(None).len() == 1);
    for token in a.run_cancellations.lock().unwrap().values() {
        token.cancel();
    }
    until(|| codevalanche_browser_data::list_downloads(dir.path(), &json!({})).is_some_and(|rows| rows.len() == 1));
    let rows = serde_json::to_value(codevalanche_browser_data::list_downloads(
        dir.path(),
        &json!({}),
    ))
    .unwrap();
    assert_eq!(rows[0]["status"], "cancelled");
    assert_eq!(rows[0]["grantedBy"], "prompt: aborted");
    assert_eq!(rows[0]["savedPath"], "");
    assert!(source.exists());
    assert!(!dir.path().join("home/Downloads/a.txt").exists());
}
#[test]
fn filename_and_refusal_copy_match_node() {
    for (raw, expected) in [
        ("../a:b.txt", "_a_b.txt"),
        ("\0a/b\\c?.txt", "a_b_c_.txt"),
        ("...   ", "download"),
    ] {
        assert_eq!(policy::sanitize_filename(raw), expected);
    }
    assert_eq!(
        policy::sanitize_filename(&("a".repeat(200) + ".zip")),
        "a".repeat(176) + ".zip"
    );
    assert_eq!(policy::describe_open_refusal("https://example.test","timeout"),"The request to open https://example.test expired before the person answered, so the site stays closed. Ask again if you still need it.");
}

#[test]
fn invalid_settings_authority_cannot_turn_ask_into_allow_and_default_run_key_is_legacy() {
    let (_dir, a) = fixture();
    // A file the policy cannot trust is not read at all: each setting is its
    // default. Opening websites defaults to Allow since the maintainer's rule of
    // 15 Nov 2026 (6ab187c68e); downloads still default to Block. The file
    // asks for the opposite of both, so neither default can come from it.
    fs::write(a.profile.settings_path.as_ref().unwrap(),json!({"schemaVersion":"unsupported","providers":[],"browser":{"openWebsites":"block","downloads":"allow"}}).to_string()).unwrap();
    assert_eq!(a.browser_settings()["openWebsites"], "allow");
    assert_eq!(a.browser_settings()["downloads"], "block");
    let mut i = input();
    i["runKey"] = Value::Null;
    assert_eq!(
        policy::run_token_key(&request("u"), &i),
        "[\"fixture-tenant\",\"u\",\"fixture-workspace\",\"default\"]"
    );
}

#[test]
fn missing_download_source_records_failed_without_partial_target() {
    let (dir, a) = fixture();
    let destination = dir.path().join("save");
    settings(
        &a,
        json!({"downloads":"allow","downloadDirectory":destination}),
    );
    queue_download(
        &a,
        &request("u"),
        &input(),
        &json!({"url":"https://example.test/file","suggestedFilename":"a.txt","filePath":dir.path().join("missing-owned-chromium-file"),"state":"completed"}),
    );
    until(|| codevalanche_browser_data::list_downloads(dir.path(), &json!({})).is_some_and(|rows| rows.len() == 1));
    let rows = serde_json::to_value(codevalanche_browser_data::list_downloads(
        dir.path(),
        &json!({}),
    ))
    .unwrap();
    assert_eq!(rows[0]["status"], "failed");
    assert_eq!(rows[0]["savedPath"], "");
    assert_eq!(rows[0]["grantedBy"], "settings: downloads = allow");
    assert!(rows[0]["error"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(!destination.join("a.txt").exists());
}

#[test]
fn already_cancelled_run_never_reports_a_phantom_pending_prompt() {
    let (_dir, a) = fixture();
    settings(&a, json!({"openWebsites":"ask"}));
    let r = request("u");
    let mut i = input();
    i["prepareOnly"] = json!(true);
    let cancelled = BrowserCancellation::default();
    cancelled.cancel();
    a.run_cancellations
        .lock()
        .unwrap()
        .insert(policy::run_token_key(&r, &i), cancelled);
    let result = a.may_open(&r, &i, &BrowserCancellation::default());
    assert!(result.is_err());
    assert!(a.consents.list(None).is_empty());
}

#[test]
fn resume_page_budget_does_not_cancel_or_expire_the_question() {
    let (_dir, a) = fixture();
    settings(&a, json!({"openWebsites":"ask"}));
    let r = request("u");
    let mut i = input();
    i["prepareOnly"] = json!(true);
    let prepared = a.may_open(&r, &i, &BrowserCancellation::default()).unwrap();
    let id = prepared["requestId"].as_str().unwrap();
    i.as_object_mut().unwrap().remove("prepareOnly");
    i["requestId"] = json!(id);
    let page = a
        .finish_open_page(
            &r,
            &i,
            Some("https://example.test"),
            id,
            &BrowserCancellation::default(),
            Duration::from_millis(20),
        )
        .unwrap();
    assert_eq!(page["pending"], true);
    assert_eq!(page["requestId"], id);
    assert_eq!(a.consents.list(None).len(), 1);
    assert!(a.consents.list(None)[0].expires_at.is_none());
    a.consents.decide(id, "allow_once", None).unwrap();
    assert_eq!(
        a.may_open(&r, &i, &BrowserCancellation::default()).unwrap()["consentEvents"][0]["step"],
        "browser.consent_answered"
    );
}

#[test]
fn unbound_questions_keep_default_deadline_and_explicit_timeout_wins() {
    let (_dir, a) = fixture();
    settings(&a, json!({"openWebsites":"ask"}));
    let r = request("u");
    let mut i = input();
    i["prepareOnly"] = json!(true);
    i["runBoundLifetime"] = json!(false);
    let prepared = a.may_open(&r, &i, &BrowserCancellation::default()).unwrap();
    assert_eq!(prepared["timeoutMs"], 120000);
    assert!(a.consents.list(None)[0].expires_at.is_some());
    a.consents.cancel(prepared["requestId"].as_str().unwrap());
    i["runBoundLifetime"] = json!(true);
    i["consentTimeoutMs"] = json!(25);
    let prepared = a.may_open(&r, &i, &BrowserCancellation::default()).unwrap();
    assert_eq!(prepared["timeoutMs"], 25);
    assert!(a.consents.list(None)[0].expires_at.is_some());
    std::thread::sleep(Duration::from_millis(40));
    i.as_object_mut().unwrap().remove("prepareOnly");
    i["requestId"] = prepared["requestId"].clone();
    let refused = body(
        a.may_open(&r, &i, &BrowserCancellation::default())
            .unwrap_err(),
    );
    assert_eq!(
        refused["consentEvents"][0]["step"],
        "browser.consent_timed_out"
    );
}

#[test]
fn raw_download_saved_path_uses_the_same_store_without_replacing_utf16() {
    let (dir, _) = fixture();
    let raw = r#"{"id":"raw-fixture","workspaceId":"fixture","origin":"https://example.test","url":"https://example.test/file","filename":"file.txt","savedPath":"C:\\synthetic\\\ud800","bytes":1,"status":"saved","grantedBy":"fixture","startedAt":"2026-10-28T12:00:00.000Z","completedAt":"2026-10-28T12:00:00.000Z","error":null}"#;
    assert!(codevalanche_browser_data::record_download_json(
        dir.path(),
        raw
    ));
    let wire = serde_json::to_string(&codevalanche_browser_data::list_downloads(
        dir.path(),
        &json!({}),
    ))
    .unwrap();
    assert!(wire.contains("\\ud800"));
    assert!(!wire.contains('\u{fffd}'));
}

#[test]
fn relative_chosen_download_directory_uses_the_embedding_working_directory() {
    let (dir, a) = fixture();
    settings(&a, json!({"downloads":"ask"}));
    let source = dir.path().join("source-file");
    fs::write(&source, b"relative fixture").unwrap();
    queue_download(
        &a,
        &request("u"),
        &input(),
        &json!({"state":"completed","url":"https://example.test/file","suggestedFilename":"relative.txt","filePath":source}),
    );
    until(|| !a.consents.list(None).is_empty());
    let question = a.consents.list(None)[0].clone();
    a.consents
        .decide(&question.id, "allow_once", Some("relative-directory"))
        .unwrap();
    until(|| codevalanche_browser_data::list_downloads(dir.path(), &json!({})).is_some_and(|rows| !rows.is_empty()));
    assert_eq!(
        fs::read(
            dir.path()
                .join("node-working-directory/relative-directory/relative.txt")
        )
        .unwrap(),
        b"relative fixture"
    );
    let rows = codevalanche_browser_data::list_downloads(dir.path(), &json!({})).unwrap();
    assert_eq!(
        rows[0].saved_path.to_unicode().unwrap(),
        std::path::PathBuf::from("relative-directory")
            .join("relative.txt")
            .to_str()
            .unwrap()
    );
}

#[test]
fn chosen_utf16_directory_preserves_logical_record_and_uses_node_fs_encoding() {
    let (dir, a) = fixture();
    settings(&a, json!({"downloads":"ask"}));
    let source = dir.path().join("source-file");
    fs::write(&source, b"raw path fixture").unwrap();
    queue_download(
        &a,
        &request("u"),
        &input(),
        &json!({"state":"completed","url":"https://example.test/file","suggestedFilename":"file.txt","filePath":source}),
    );
    until(|| !a.consents.list(None).is_empty());
    let question = a.consents.list(None)[0].clone();
    let mut units = dir
        .path()
        .join("chosen-")
        .to_str()
        .unwrap()
        .encode_utf16()
        .collect::<Vec<_>>();
    units.push(0xd800);
    let chosen = codevalanche_browser_data::Utf16String::from_units(units);
    let raw = format!(
        r#"{{"requestId":"{}","decision":"allow_once","saveDirectory":{}}}"#,
        question.id,
        chosen.json_text()
    );
    assert_eq!(
        a.consents
            .route("POST", &[], raw.as_bytes(), &a.profile)
            .status,
        200
    );
    until(|| codevalanche_browser_data::list_downloads(dir.path(), &json!({})).is_some_and(|rows| !rows.is_empty()));
    let rows = codevalanche_browser_data::list_downloads(dir.path(), &json!({})).unwrap();
    assert_eq!(rows[0].status, "saved");
    assert!(rows[0].saved_path.as_units().contains(&0xd800));
    assert_eq!(
        fs::read(std::path::PathBuf::from(chosen.to_node_fs_input()).join("file.txt")).unwrap(),
        b"raw path fixture"
    );
}

fn queue_download(
    authority: &BrowserAuthority,
    request: &BrowserRequest,
    input: &Value,
    download: &Value,
) {
    let run = authority.persistent_run_cancel(request, input);
    authority.queue_download_save_with_lease(input, download, run, None);
}
