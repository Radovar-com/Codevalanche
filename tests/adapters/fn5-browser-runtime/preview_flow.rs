mod fixture;
use fixture::*;

#[test]
fn native_preview_preserves_snapshot_identity_and_exact_artifact_serialization() {
    let fixture = Fixture::new();
    let result = fixture.call("observe", json!({})).unwrap();
    assert_eq!(result["snapshot"]["sessionKey"], "cws_preview:default");
    assert_eq!(result["url"], format!("{}/", fixture.origin));
    assert_eq!(result["evidence"]["runKey"], Value::Null);
    let evidence = std::fs::read_to_string(result["evidencePath"].as_str().unwrap()).unwrap();
    let mut binding = result["evidence"].clone();
    binding.as_object_mut().unwrap().remove("receipt");
    let expected = json!({"version":2,"binding":binding,"title":"FN-5 browser fixture","consoleErrors":[],"networkFailures":[],"droppedMessageCount":0,"screenshotSha256":null,"receipt":result["evidence"]["receipt"]});
    assert_eq!(evidence, serde_json::to_string_pretty(&expected).unwrap());
    assert!(fixture
        .root
        .path()
        .join("workspaces/local-dev/cws_preview/.creator/browser-evidence")
        .is_dir());
}

#[test]
fn native_preview_append_and_history_keep_the_existing_outcomes() {
    let fixture = Fixture::new();
    fixture.call("observe", json!({})).unwrap();
    let first = fixture
        .call("history", json!({"direction":"back"}))
        .unwrap();
    assert_eq!(first["url"], format!("{}/", fixture.origin));
    assert_eq!(first["history"]["moved"], false);
    assert_eq!(first["history"]["returnedToOrigin"], true);
    fixture
        .call("type", json!({"selector":"#name","text":"A"}))
        .unwrap();
    fixture
        .call("type", json!({"selector":"#name","text":"B","clear":false}))
        .unwrap();
    let result = fixture.call("click", json!({"selector":"#save"})).unwrap();
    assert!(result["visibleText"].as_str().unwrap().contains("AB"));
    assert!(result["snapshot"]["snapshotId"].is_string());
    let error = fixture
        .call("click", json!({"ref":"e1","snapshotId":"stale-fixture"}))
        .unwrap_err();
    assert_eq!(error["code"], "BrowserStaleReference");
}

#[test]
fn native_preview_keeps_page_network_alive_between_agent_commands() {
    let fixture = Fixture::with_background(true);
    fixture.call("observe", json!({})).unwrap();
    thread::sleep(Duration::from_millis(1800));
    assert!(
        fixture.pulses.load(Ordering::Acquire) > 0,
        "a timer fetch must be serviced while no Node or agent command is running"
    );
}

#[test]
fn native_preview_raw_label_title_and_visible_text_survive_the_wire() {
    let fixture = Fixture::with_script(
        false,
        r#"document.title='Raw title\uD800';const raw=document.createElement('button');raw.setAttribute('data-testid','raw\uD800');raw.textContent='a'.repeat(119)+'😀';raw.onclick=()=>{raw.textContent='Clicked raw'};document.body.prepend(raw);"#,
    );
    let response = fixture.raw_call("observe", json!({}));
    assert_eq!(
        response.status,
        200,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let wire = String::from_utf8(response.body).unwrap();
    assert!(wire.contains("Raw title\\ud800"), "{wire}");
    assert!(wire.contains("\\ud83d"));
    assert!(!wire.contains('\u{fffd}'));
    let snapshot = wire
        .split("\"snapshotId\":\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    let clicked = fixture.raw_call("click", json!({"ref":"e1","snapshotId":snapshot}));
    assert_eq!(
        clicked.status,
        200,
        "{}",
        String::from_utf8_lossy(&clicked.body)
    );
    assert!(String::from_utf8(clicked.body)
        .unwrap()
        .contains("Clicked raw"));
}

#[test]
fn native_controller_policy_block_precedes_click_effects() {
    let fixture = Fixture::with_script(
        false,
        "document.querySelector('#save').onclick=()=>fetch('/pulse')",
    );
    fixture.call("observe", json!({})).unwrap();
    std::fs::write(fixture.root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"block","downloads":"block"}}).to_string()).unwrap();
    let response = fixture.raw_call("click", json!({"selector":"#save"}));
    assert_eq!(
        response.status,
        403,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["code"],
        "browser_open_site_blocked"
    );
    assert_eq!(fixture.pulses.load(Ordering::Acquire), 0);
}
#[test]
fn native_controller_default_type_appends_like_source() {
    let fixture = Fixture::new();
    fixture
        .call("type", json!({"selector":"#name","text":"A","clear":true}))
        .unwrap();
    fixture
        .call("type", json!({"selector":"#name","text":"B"}))
        .unwrap();
    let result = fixture.call("click", json!({"selector":"#save"})).unwrap();
    assert!(
        result["visibleText"].as_str().unwrap().contains("AB"),
        "{result}"
    );
}
#[test]
fn native_controller_launch_retirement_cancels_active_before_timeout() {
    let fixture = Fixture::new();
    fixture.call("observe", json!({})).unwrap();
    let authority = fixture.authority.clone();
    let request = fixture.command("observe", json!({"waitMs":30000}));
    let (tx, rx) = std::sync::mpsc::channel();
    let job = thread::spawn(move || tx.send(authority.answer(request)).unwrap());
    thread::sleep(Duration::from_millis(100));
    fixture
        .authority
        .retire_launch("local-dev", "cws_preview", "fixture-launch");
    let received = rx.recv_timeout(Duration::from_millis(700));
    let timely = received.is_ok();
    if !timely {
        fixture.authority.retire_sessions();
    }
    job.join().unwrap();
    assert!(
        timely,
        "retired launch must interrupt its in-flight browser command before its wait timeout"
    );
}
#[test]
fn native_controller_cancel_does_not_allow_queued_effect() {
    let fixture = Fixture::with_script(
        false,
        "document.querySelector('#save').onclick=()=>fetch('/pulse')",
    );
    fixture.call("observe", json!({})).unwrap();
    let authority = fixture.authority.clone();
    let a = fixture.command("observe", json!({"waitMs":30000}));
    let first = thread::spawn(move || authority.answer(a));
    thread::sleep(Duration::from_millis(80));
    let authority = fixture.authority.clone();
    let b = fixture.command("click", json!({"selector":"#save"}));
    let second = thread::spawn(move || authority.answer(b));
    thread::sleep(Duration::from_millis(50));
    assert_eq!(fixture.raw_call("cancel", json!({})).status, 200);
    first.join().unwrap();
    let after = second.join().unwrap();
    assert_ne!(
        after.status, 200,
        "a queued command admitted before cancellation must not dispatch later"
    );
    assert_eq!(
        fixture.pulses.load(Ordering::Acquire),
        0,
        "queued click escaped cancellation and fetched /pulse"
    );
}
#[test]
fn native_controller_human_control_invalidates_refs_across_runs() {
    let fixture = Fixture::new();
    let first = fixture.call("observe", json!({"runKey":"run-a"})).unwrap();
    fixture.call("observe", json!({"runKey":"run-b"})).unwrap();
    fixture.raw_call("human_control", json!({"runKey":"run-b"}));
    let error = fixture
        .call(
            "click",
            json!({"runKey":"run-a","ref":"e1","snapshotId":first["snapshot"]["snapshotId"]}),
        )
        .unwrap_err();
    assert_eq!(error["code"], "BrowserInterruptedByHuman");
}

#[test]
fn preview_screenshot_never_installs_the_studio_client_cookie() {
    let fixture = Fixture::new();
    let mut input = fixture.command("observe", json!({}));
    input.path = "/api/codevalanche-desktop/browser/screenshot".into();
    input.body=serde_json::to_vec(&json!({"url":format!("{}/",fixture.origin),"workspaceId":"cws_preview","width":480,"height":360})).unwrap();
    input.headers.push(("cookie".into(),"codevalanche_proxy_client=must-not-enter-preview; codevalanche_session=must-not-enter-preview-either".into()));
    let answer = fixture.authority.answer(input);
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    assert!(answer
        .headers
        .iter()
        .any(|(name, _)| name == "X-Codevalanche-Preview-Evidence-Receipt"));
    assert!(!fixture
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|request| request.contains("must-not-enter-preview")));
}

#[test]
fn native_idle_download_completion_prompts_and_saves_once_without_a_followup_preview_command() {
    let fixture=Fixture::with_script(false,"const a=document.createElement('a');a.id='download';a.href='/fixture-download';a.download='fixture.txt';a.textContent='Download fixture';document.body.prepend(a)");
    let save = fixture.root.path().join("saved");
    std::fs::write(fixture.root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow","downloads":"ask","downloadDirectory":save}}).to_string()).unwrap();
    let auth = json!({"granted":true,"grantedBy":"fixture explicit grant"});
    fixture
        .call(
            "observe",
            json!({"runKey":"download-run","runBoundLifetime":true,"downloadAuthorization":auth}),
        )
        .unwrap();
    fixture.call("click",json!({"runKey":"download-run","runBoundLifetime":true,"selector":"#download","downloadAuthorization":auth})).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let pending = loop {
        let pending = fixture.route(
            "GET",
            "/api/codevalanche-desktop/browser/consent",
            Value::Null,
        );
        if pending["requests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["kind"] == "download")
        {
            break pending;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "idle completion never queued a native save prompt"
        );
        thread::sleep(Duration::from_millis(20));
    };
    let rows = pending["requests"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert!(rows[0]["expiresAt"].is_null());
    assert!(!save.join("fixture.txt").exists());
    fixture.route(
        "POST",
        "/api/codevalanche-desktop/browser/consent",
        json!({"requestId":rows[0]["id"],"decision":"allow_once"}),
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        let rows = fixture.route(
            "GET",
            "/api/codevalanche-desktop/browser/downloads",
            Value::Null,
        );
        if !rows["entries"].as_array().unwrap().is_empty() {
            assert_eq!(rows["entries"].as_array().unwrap().len(), 1);
            assert_eq!(rows["entries"][0]["status"], "saved");
            assert_eq!(rows["entries"][0]["grantedBy"], "prompt: allowed once");
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        std::fs::read(save.join("fixture.txt")).unwrap(),
        b"fixture bytes"
    );
}

#[test]
fn download_capability_cannot_be_activated_after_unauthorized_session_creation() {
    let fixture=Fixture::with_script(false,"const a=document.createElement('a');a.id='download';a.href='/fixture-download';a.download='fixture.txt';a.textContent='Download fixture';document.body.prepend(a)");
    let save = fixture.root.path().join("saved");
    std::fs::write(fixture.root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow","downloads":"allow","downloadDirectory":save}}).to_string()).unwrap();
    fixture.call("observe", json!({})).unwrap();
    let result=fixture.call("click",json!({"selector":"#download","downloadAuthorization":{"granted":true,"grantedBy":"late grant"}})).unwrap();
    assert!(result["policyDecisions"].as_array().is_some_and(|rows| rows
        .iter()
        .any(|row| row["kind"] == "download" && row["decision"] == "denied")));
    assert!(!save.join("fixture.txt").exists());
    assert!(fixture.route(
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        Value::Null
    )["requests"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn scroll_requires_a_target_and_the_source_nonzero_delta_refusal() {
    let fixture = Fixture::new();
    fixture.call("observe", json!({})).unwrap();
    let missing = fixture.raw_call("scroll", json!({"deltaY":100}));
    assert_eq!(
        serde_json::from_slice::<Value>(&missing.body).unwrap()["code"],
        "BrowserTargetUnavailable"
    );
    let zero = fixture.raw_call(
        "scroll",
        json!({"selector":"#missing","deltaX":0,"deltaY":0}),
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&zero.body).unwrap()["error"],
        "Preview browser wheel input requires a non-zero bounded delta."
    );
}

#[test]
fn scroll_applies_both_source_deltas_through_the_native_request_projection() {
    let fixture = Fixture::with_script(false, include_str!("scroll-fixture.js"));
    let first = fixture.call("observe", json!({})).unwrap();
    assert_eq!(first["title"], "Wheel 0,0");
    let scrolled = fixture
        .call(
            "scroll",
            json!({"selector":"#wheel","deltaX":320,"deltaY":240}),
        )
        .unwrap();
    assert_eq!(scrolled["title"], "Wheel 320,240");
    assert!(scrolled["visibleText"]
        .as_str()
        .unwrap()
        .contains("320,240"));
}

#[test]
fn producer_launch_mismatch_is_refused_before_chromium_or_page_effects() {
    let fixture = Fixture::new();
    let response = fixture.raw_call(
        "click",
        json!({"expectedLaunchId":"replaced-launch","selector":"#save"}),
    );
    assert_eq!(response.status, 500);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["code"],
        "BrowserNavigationChanged"
    );
    assert!(fixture.requests.lock().unwrap().is_empty());
}

#[test]
fn navigation_preserves_actual_fragment_in_binding_and_strips_only_receipt_url() {
    let fixture = Fixture::new();
    let result = fixture
        .call("navigate", json!({"url":"/fragment#section"}))
        .unwrap();
    assert_eq!(
        result["url"],
        format!("{}/fragment#section", fixture.origin)
    );
    assert_eq!(result["evidence"]["url"], result["url"]);
    assert_eq!(
        result["evidence"]["receipt"]["url"],
        format!("{}/fragment", fixture.origin)
    );
    assert_eq!(
        result["evidence"]["receipt"]["navigationGeneration"], 2,
        "first session load and explicit forced navigation are distinct source navigations"
    );
}

#[test]
fn one_shot_preview_screenshot_does_not_attest_a_removed_canonical_workspace() {
    let fixture = Fixture::new();
    let authority = fixture.authority.clone();
    let mut input = fixture.command("observe", json!({}));
    input.path = "/api/codevalanche-desktop/browser/screenshot".into();
    input.body=serde_json::to_vec(&json!({"url":format!("{}/",fixture.origin),"workspaceId":"cws_preview","width":480,"height":360})).unwrap();
    let worker = thread::spawn(move || authority.answer(input));
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while fixture.requests.lock().unwrap().is_empty() {
        assert!(
            std::time::Instant::now() < deadline,
            "capture never requested the fixture page"
        );
        thread::sleep(Duration::from_millis(5));
    }
    std::fs::rename(
        fixture.root.path().join("workspaces/local-dev/cws_preview"),
        fixture.root.path().join("retired-workspace"),
    )
    .unwrap();
    let answer = worker.join().unwrap();
    assert_ne!(
        answer.status, 200,
        "a workspace removed during capture received attested PNG bytes"
    );
    assert!(!answer
        .headers
        .iter()
        .any(|(name, _)| name == "X-Codevalanche-Preview-Evidence-Receipt"));
}

#[test]
fn click_waits_for_initiated_slow_navigation_before_returning_fresh_evidence() {
    let fixture = Fixture::with_script(false, "document.querySelector('#next').href='/slow'");
    let before = fixture.call("observe", json!({})).unwrap();
    let after = fixture.call("click", json!({"selector":"#next"})).unwrap();
    assert_eq!(after["url"], format!("{}/slow", fixture.origin));
    assert!(
        after["snapshot"]["documentGeneration"].as_u64().unwrap()
            > before["snapshot"]["documentGeneration"].as_u64().unwrap()
    );
    assert_eq!(
        after["evidence"]["receipt"]["navigationGeneration"],
        before["evidence"]["receipt"]["navigationGeneration"]
    );
}

#[test]
fn real_headed_controller_requires_proof_refs_focus_and_visible_bounds() {
    let fixture=Fixture::with_browser(false,"const far=document.createElement('button');far.id='far';far.style='position:absolute;top:1400px';far.textContent='Far fixture';document.body.append(far);document.querySelector('#name').addEventListener('input',()=>document.querySelector('#result').textContent=document.querySelector('#name').value)",true);
    let proof = json!({"version":1,"capability":"codevalanche_desktop_visible_browser_input","capabilityToken":"a".repeat(64),"consent":"run_preview","locality":"local","workspaceId":"cws_preview","runKey":"visible-run"});
    let initial = fixture
        .call(
            "observe",
            json!({"runKey":"visible-run","trustedVisibleInputAuthority":proof}),
        )
        .unwrap();
    let element = |snapshot: &Value, selector: &str| {
        snapshot["interactiveElements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|element| element["selector"] == selector)
            .unwrap()["ref"]
            .clone()
    };
    let raw=fixture.raw_call("click",json!({"runKey":"visible-run","trustedVisibleInputRequired":true,"trustedVisibleInputAuthority":proof,"selector":"#save"}));
    assert!(String::from_utf8(raw.body)
        .unwrap()
        .contains("trusted_visible_browser_input_refused"));
    let far=fixture.raw_call("click",json!({"runKey":"visible-run","trustedVisibleInputRequired":true,"trustedVisibleInputAuthority":proof,"ref":element(&initial,"#far"),"snapshotId":initial["snapshot"]["snapshotId"]}));
    assert!(String::from_utf8(far.body)
        .unwrap()
        .contains("target bounds must stay fully inside the visible page viewport"));
    let typed=fixture.call("type",json!({"runKey":"visible-run","trustedVisibleInputRequired":true,"trustedVisibleInputAuthority":proof,"ref":element(&initial,"#name"),"snapshotId":initial["snapshot"]["snapshotId"],"text":"Trusted fixture","clear":true})).unwrap();
    assert!(typed["visibleText"]
        .as_str()
        .unwrap()
        .contains("Trusted fixture"));
    let pressed=fixture.call("press",json!({"runKey":"visible-run","trustedVisibleInputRequired":true,"trustedVisibleInputAuthority":proof,"key":"ArrowLeft"})).unwrap();
    assert!(pressed["snapshot"]["snapshotId"].is_string());
    let mut malformed = proof.clone();
    malformed["version"] = json!(2);
    let refused = fixture.raw_call(
        "observe",
        json!({"runKey":"visible-run","trustedVisibleInputAuthority":malformed}),
    );
    assert!(String::from_utf8(refused.body)
        .unwrap()
        .contains("trusted_visible_browser_input_refused"));
}

#[test]
fn headless_session_identity_and_receipt_chain_follow_preview_run_across_artifact_workspaces() {
    let fixture = Fixture::new();
    let other = fixture
        .root
        .path()
        .join("workspaces/local-dev/cws_artifacts");
    std::fs::create_dir_all(other.join(".creator")).unwrap();
    let mut manifest: Value = serde_json::from_slice(
        &std::fs::read(
            fixture
                .root
                .path()
                .join("workspaces/local-dev/cws_preview/.creator/workspace.json"),
        )
        .unwrap(),
    )
    .unwrap();
    manifest["id"] = json!("cws_artifacts");
    manifest["rootDir"] = json!(other);
    std::fs::write(
        other.join(".creator/workspace.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    let first = fixture.call("observe", json!({})).unwrap();
    let reference = first["interactiveElements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|element| element["selector"] == "#save")
        .unwrap()["ref"]
        .clone();
    let second=fixture.call("click",json!({"artifactWorkspaceId":"cws_artifacts","ref":reference,"snapshotId":first["snapshot"]["snapshotId"]})).unwrap();
    assert_eq!(
        second["snapshot"]["sessionGeneration"],
        first["snapshot"]["sessionGeneration"]
    );
    assert_eq!(
        second["evidence"]["receipt"]["previousReceiptSha256"],
        first["evidence"]["receipt"]["receiptSha256"]
    );
    assert_eq!(
        second["evidence"]["receipt"]["workspaceId"],
        "cws_artifacts"
    );
    assert!(std::path::Path::new(second["evidencePath"].as_str().unwrap()).starts_with(other));
}

#[test]
fn stopped_one_shot_launch_is_refused_before_page_capture() {
    let fixture = Fixture::new();
    fixture
        .authority
        .retire_launch("local-dev", "cws_preview", "fixture-launch");
    let mut input = fixture.command("observe", json!({}));
    input.path = "/api/codevalanche-desktop/browser/screenshot".into();
    input.body = serde_json::to_vec(
        &json!({"url":format!("{}/",fixture.origin),"workspaceId":"cws_preview"}),
    )
    .unwrap();
    let answer = fixture.authority.answer(input);
    assert_eq!(answer.status, 409);
    assert_eq!(
        serde_json::from_slice::<Value>(&answer.body).unwrap()["refusal"]["code"],
        "stale_launch"
    );
    assert!(fixture.requests.lock().unwrap().is_empty());
}

#[test]
fn accepted_download_keeps_the_original_artifact_and_run_when_a_later_command_changes_scope() {
    let fixture = Fixture::with_script(
        false,
        "document.querySelector('#download').href='/fixture-download'",
    );
    fixture.create_artifact_workspace("cws_artifacts");
    let destination = fixture.root.path().join("saved");
    std::fs::write(fixture.root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow","downloads":"ask","downloadDirectory":destination}}).to_string()).unwrap();
    let auth = json!({"granted":true,"grantedBy":"fixture grant"});
    fixture
        .call(
            "observe",
            json!({"runKey":"same-run","runBoundLifetime":true,"downloadAuthorization":auth}),
        )
        .unwrap();
    fixture.call("click",json!({"runKey":"same-run","runBoundLifetime":true,"selector":"#download","downloadAuthorization":auth})).unwrap();
    fixture.call("observe",json!({"runKey":"same-run","runBoundLifetime":true,"artifactWorkspaceId":"cws_artifacts"})).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let question = loop {
        let rows = fixture.route(
            "GET",
            "/api/codevalanche-desktop/browser/consent",
            Value::Null,
        );
        if let Some(row) = rows["requests"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["kind"] == "download")
        {
            break row.clone();
        }
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(question["workspaceId"], "cws_preview");
    assert_eq!(question["runKey"], "same-run");
    fixture.route(
        "POST",
        "/api/codevalanche-desktop/browser/consent",
        json!({"requestId":question["id"],"decision":"allow_once"}),
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        let rows = fixture.route(
            "GET",
            "/api/codevalanche-desktop/browser/downloads",
            Value::Null,
        );
        if let Some(row) = rows["entries"].as_array().unwrap().first() {
            assert_eq!(row["workspaceId"], "cws_preview");
            assert_eq!(row["status"], "saved");
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn same_document_history_reports_null_response_semantics_without_incrementing_navigation_generation(
) {
    let fixture = Fixture::new();
    let before = fixture.call("observe", json!({})).unwrap();
    fixture.call("navigate", json!({"url":"/#hash"})).unwrap();
    let after = fixture
        .call("history", json!({"direction":"back"}))
        .unwrap();
    assert_eq!(after["history"]["moved"], false);
    assert_eq!(after["url"], format!("{}/", fixture.origin));
    assert_eq!(
        after["evidence"]["receipt"]["navigationGeneration"],
        before["evidence"]["receipt"]["navigationGeneration"]
            .as_u64()
            .unwrap()
            + 1
    );
}

#[test]
fn history_wait_until_load_includes_delayed_resources_before_capture() {
    let fixture=Fixture::with_script(false,"const image=new Image();image.src='/delayed-image';document.body.append(image);window.addEventListener('load',()=>document.querySelector('#result').textContent='Resource ready')");
    fixture.call("observe", json!({})).unwrap();
    let after = fixture
        .call("history", json!({"direction":"reload","waitUntil":"load"}))
        .unwrap();
    assert!(after["visibleText"]
        .as_str()
        .unwrap()
        .contains("Resource ready"));
}

#[test]
fn issued_scalar_refs_keep_long_and_trailing_bom_selectors_outside_the_raw_model_gate() {
    let fixture = Fixture::with_script(
        false,
        r#"for(const id of ['x'.repeat(1200),'bom\uFEFF']){const button=document.createElement('button');button.id=id;button.textContent=id.length>100?'Long issued':'BOM issued';button.onclick=()=>document.querySelector('#result').textContent='Clicked '+button.textContent;document.body.prepend(button)}"#,
    );
    let first = fixture.call("observe", json!({})).unwrap();
    let find = |observation: &Value, label: &str| {
        observation["interactiveElements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["text"] == label)
            .unwrap()["ref"]
            .clone()
    };
    let second = fixture
        .call(
            "click",
            json!({"ref":find(&first,"Long issued"),"snapshotId":first["snapshot"]["snapshotId"]}),
        )
        .unwrap();
    assert!(second["visibleText"]
        .as_str()
        .unwrap()
        .contains("Clicked Long issued"));
    let third = fixture
        .call(
            "click",
            json!({"ref":find(&second,"BOM issued"),"snapshotId":second["snapshot"]["snapshotId"],"timeoutMs":500}),
        )
        .unwrap_err();
    assert_eq!(third["code"], "BrowserActionTimeout");
}

#[test]
fn consent_wait_does_not_pause_network_service_for_the_existing_owned_page() {
    let fixture = Fixture::with_script(false, "setInterval(()=>fetch('/pulse'),200)");
    fixture.call("observe", json!({})).unwrap();
    std::fs::write(fixture.root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask","downloads":"block"}}).to_string()).unwrap();
    let before = fixture.pulses.load(Ordering::Acquire);
    let authority = fixture.authority.clone();
    let request=fixture.command("consent_open",json!({"sessionKey":"cws_preview:default","url":"https://other.example.test","runBoundLifetime":true}));
    let waiting = thread::spawn(move || authority.answer(request));
    thread::sleep(Duration::from_millis(1200));
    let pulses = fixture.pulses.load(Ordering::Acquire);
    fixture.authority.retire_sessions();
    waiting.join().unwrap();
    assert!(
        pulses >= before + 3,
        "a pending consent handshake stopped the page network event pump"
    );
}

#[test]
fn preview_ignores_unknown_raw_utf16_fields_and_object_keys() {
    let fixture = Fixture::new();
    let mut input = fixture.command("observe", json!({}));
    let mut text = String::from_utf8(input.body).unwrap();
    text.pop();
    text.push_str(r#", "extra":"\ud800", "\udfff":{"nested":"\ud800"}}"#);
    input.body = text.into_bytes();
    let answer = fixture.authority.answer(input);
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
}

#[test]
fn known_raw_selector_text_and_wait_inputs_remain_utf16() {
    let fixture = Fixture::with_script(
        false,
        r#"const input=document.createElement('input');input.setAttribute('data-testid','raw\uD800');input.addEventListener('input',()=>document.querySelector('#result').textContent=input.value);document.body.prepend(input)"#,
    );
    let mut input = fixture.command("type", json!({}));
    let mut body = String::from_utf8(input.body).unwrap();
    body.pop();
    body.push_str(r#", "selector":"[data-testid=\"raw\ud800\"]", "text":"typed\ud800", "clear":true, "waitForSelector":"[data-testid=\"raw\ud800\"]", "waitForText":"typed\ufffd"}"#);
    input.body = body.into_bytes();
    let answer = fixture.authority.answer(input);
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    let wire = String::from_utf8(answer.body).unwrap();
    assert!(wire.contains("typed\u{fffd}"), "{wire}");
    assert!(
        wire.contains("\\ud800"),
        "the selector must remain lossless: {wire}"
    );
}
#[test]
fn raw_dialog_messages_and_disclosure_bypass_scalar_value() {
    let fixture = Fixture::with_script(
        false,
        r#"document.querySelector('#dialog').onclick=()=>alert('dialog\uD800')"#,
    );
    fixture.call("observe", json!({})).unwrap();
    let answer = fixture.raw_call("click", json!({"selector":"#dialog"}));
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    let wire = String::from_utf8(answer.body).unwrap();
    assert!(wire.contains("dialog\u{fffd}"), "{wire}");
    assert!(wire.contains("\"sideEffects\""));
}
#[test]
fn raw_download_grantor_is_allowed_and_retained_in_policy_wire() {
    let fixture = Fixture::with_script(
        false,
        "document.querySelector('#download').href='/fixture-download'",
    );
    std::fs::write(fixture.root.path().join("profile/settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow","downloads":"allow","downloadDirectory":fixture.root.path().join("saved")}}).to_string()).unwrap();
    let raw_request = |action: &str, selector: Option<&str>| {
        let mut input = fixture.command(action, json!({}));
        let mut body = String::from_utf8(input.body).unwrap();
        body.pop();
        body.push_str(r#", "downloadAuthorization":{"granted":true,"grantedBy":"grant\ud800"}"#);
        if let Some(selector) = selector {
            body.push_str(&format!(
                ",\"selector\":{}",
                serde_json::to_string(selector).unwrap()
            ));
        }
        body.push('}');
        input.body = body.into_bytes();
        input
    };
    assert_eq!(
        fixture
            .authority
            .answer(raw_request("observe", None))
            .status,
        200
    );
    let answer = fixture
        .authority
        .answer(raw_request("click", Some("#download")));
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    let wire = String::from_utf8(answer.body).unwrap();
    assert!(wire.contains("grant\\ud800"));
    assert!(!wire.contains('\u{fffd}'));
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while fixture.route(
        "GET",
        "/api/codevalanche-desktop/browser/downloads",
        Value::Null,
    )["entries"]
        .as_array()
        .unwrap()
        .is_empty()
    {
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
}

mod download_failures;
