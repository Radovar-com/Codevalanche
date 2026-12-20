use crate::fixture::*;

fn truncated_download(mode: &str, authorized: bool) -> Fixture {
    let fixture = Fixture::with_script(
        false,
        "document.querySelector('#download').href='/truncated-download'",
    );
    std::fs::write(
        fixture.root.path().join("profile/settings.json"),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow","downloads":mode,"askWhereToSaveDownloads":false,"downloadDirectory":fixture.root.path().join("saved")}}).to_string(),
    )
    .unwrap();
    let mut input = json!({"runKey":"interrupted-run","runBoundLifetime":true});
    if authorized {
        input["downloadAuthorization"] =
            json!({"granted":true,"grantedBy":"synthetic explicit download authorization"});
    }
    fixture.call("observe", input.clone()).unwrap();
    input["selector"] = json!("#download");
    let observation = fixture.call("click", input).unwrap();
    if !authorized {
        assert!(observation["policyDecisions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| { row["kind"] == "download" && row["decision"] == "denied" }));
    }
    fixture
}

fn wait_for_failed_row(fixture: &Fixture, granted_by: &str) {
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let row = loop {
        let rows = fixture.route(
            "GET",
            "/api/codevalanche-desktop/browser/downloads",
            Value::Null,
        );
        if let Some(row) = rows["entries"].as_array().unwrap().first() {
            break row.clone();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "an authorized interrupted download disappeared from history"
        );
        thread::sleep(Duration::from_millis(10));
    };
    // Source Node24.18.1 + Chromium156 actual capture precedes this fix:
    // scratchpad/fn5/source-download-failure-output.txt.
    assert_eq!(row["status"], "failed");
    assert_eq!(row["workspaceId"], "cws_preview");
    assert_eq!(row["filename"], "interrupted.txt");
    assert_eq!(row["savedPath"], "");
    assert_eq!(row["bytes"], Value::Null);
    assert_eq!(row["error"], "download.saveAs: canceled");
    assert_eq!(row["grantedBy"], granted_by);
    assert!(row["startedAt"].is_string());
    assert!(row["completedAt"].is_string());
    assert_eq!(
        std::fs::read_dir(fixture.root.path().join("saved"))
            .unwrap()
            .count(),
        0
    );
}

#[test]
fn authorized_truncated_download_records_failure_without_a_saved_file() {
    let fixture = truncated_download("allow", true);
    wait_for_failed_row(&fixture, "settings: downloads = allow");
}

#[test]
fn interrupted_ask_download_keeps_real_consent_before_recording_failure() {
    let fixture = truncated_download("ask", true);
    let store = fixture.authority.consent_store();
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let id = loop {
        if let Some(question) = store.list(None).iter().find(|row| row.kind == "download") {
            assert_eq!(question.filename, "interrupted.txt");
            break question.id.clone();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the original download consent was lost on network failure"
        );
        thread::sleep(Duration::from_millis(10));
    };
    let before = fixture.route(
        "GET",
        "/api/codevalanche-desktop/browser/downloads",
        Value::Null,
    );
    assert!(before["entries"].as_array().unwrap().is_empty());
    store.decide(&id, "allow_once", None).unwrap();
    wait_for_failed_row(&fixture, "prompt: allowed once");
}

#[test]
fn unauthorized_truncated_download_has_no_save_callback_or_history_row() {
    let fixture = truncated_download("allow", false);
    let rows = fixture.route(
        "GET",
        "/api/codevalanche-desktop/browser/downloads",
        Value::Null,
    );
    assert!(rows["entries"].as_array().unwrap().is_empty());
    assert!(!fixture.root.path().join("saved").exists());
    assert!(fixture.authority.consent_store().list(None).is_empty());
}
