use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const NOW: &str = "2026-10-25T12:34:56.789Z";
fn handle(root: &Path, tenant: &str, user: &str, method: &str, body: &str, now: &str) -> Value {
    let mut response = super::handle(
        root,
        &units(tenant),
        &units(user),
        method,
        body,
        now,
        WritePathState::default(),
    );
    let body = response
        .as_object_mut()
        .unwrap()
        .remove("bodyJson")
        .unwrap();
    response["body"] = serde_json::from_str(body.as_str().unwrap()).unwrap();
    response
}
static NEXT: AtomicU64 = AtomicU64::new(0);
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!(
            "astra119-app-state-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )))
    }
    fn call(&self, method: &str, body: Value) -> Value {
        handle(&self.0, "tenant", "user", method, &body.to_string(), NOW)
    }
    fn current(&self) -> PathBuf {
        self.0.join(".creator-private/studio-ui-state.json")
    }
    fn seed(&self, document: &Value) {
        fs::create_dir_all(self.current().parent().unwrap()).unwrap();
        codevalanche_fs_atomic::atomic::write_scratch_file(&self.current(), document.to_string().as_bytes()).unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn empty() -> Value {
    json!({"schemaVersion":1,"tenantId":"tenant","userId":"user","lastModelPreference":null,"lastModelChoicePreference":null,"collapsedProjectIds":[],"sidebarCollapsed":null,"sidebarOrganizerState":null,"rendererPreferences":{},"updatedAt":NOW})
}
fn success(document: Value) -> Value {
    json!({"status":200,"noStore":true,"body":{"ok":true,"studioUiState":document}})
}
fn invalid(issues: Value, no_store: bool) -> Value {
    json!({"status":400,"noStore":no_store,"body":{"ok":false,"error":"Invalid Studio UI state update.","issues":issues}})
}

#[test]
fn missing_get_returns_defaults_without_creating_storage() {
    let f = Fixture::new();
    assert_eq!(f.call("GET", Value::Null), success(empty()));
    assert!(!f.0.exists());
}

#[test]
fn physical_directory_identity_accepts_windows_verbatim_prefixes() {
    assert_eq!(
        comparable_directory(r"\\?\C:\Users\Owner\Studio", true),
        comparable_directory(r"c:\users\owner\studio", true)
    );
    assert_eq!(
        comparable_directory(r"\\?\UNC\server\share\Studio", true),
        comparable_directory(r"\\server\share\studio", true)
    );
    assert_ne!(
        comparable_directory("/one/Studio", false),
        comparable_directory("/one/studio", false)
    );
}

#[test]
fn javascript_surrogates_survive_patch_disk_and_get() {
    let f = Fixture::new();
    let raw = r#"{"lastModelPreference":{"modelId":"model\ud800","reasoningEffort":"effort\udfff"},"collapsedProjectIds":["ws\ud800"],"sidebarOrganizerState":"organizer\ud800","rendererPreferences":{"theme":"theme\ud800","codevalanche-studio:pane-layout:v2:workspace\ud800:conversation\udfff":"pane\udfff"}}"#;
    let saved = super::handle(
        &f.0,
        &units("tenant"),
        &units("user"),
        "PATCH",
        raw,
        NOW,
        WritePathState::default(),
    );
    assert_eq!(saved["status"], 200);
    let saved_body = js_json::parse(saved["bodyJson"].as_str().unwrap()).unwrap();
    let saved_doc = saved_body.get("studioUiState").unwrap();
    assert_eq!(
        saved_doc.get("lastModelPreference").unwrap().get("modelId"),
        Some(&J::String(vec![109, 111, 100, 101, 108, 0xd800]))
    );
    let disk = js_json::parse(&fs::read_to_string(f.current()).unwrap()).unwrap();
    assert_eq!(&disk, saved_doc);
    assert_eq!(
        super::handle(
            &f.0,
            &units("tenant"),
            &units("user"),
            "GET",
            "",
            NOW,
            WritePathState::default()
        ),
        saved
    );
}

#[test]
fn signed_subject_surrogate_units_survive_empty_get_patch_and_disk() {
    for surrogate in [0xd800, 0xdfff] {
        let f = Fixture::new();
        let mut user = units("user");
        user.push(surrogate);
        for (method, body) in [
            ("GET", ""),
            ("PATCH", r#"{"sidebarCollapsed":true}"#),
            ("GET", ""),
        ] {
            let result = super::handle(
                &f.0,
                &units("tenant"),
                &user,
                method,
                body,
                NOW,
                WritePathState::default(),
            );
            assert_eq!(result["status"], 200);
            let body = js_json::parse(result["bodyJson"].as_str().unwrap()).unwrap();
            assert_eq!(
                body.get("studioUiState").unwrap().get("userId"),
                Some(&J::String(user.clone()))
            );
        }
        let document = js_json::parse(&fs::read_to_string(f.current()).unwrap()).unwrap();
        assert_eq!(document.get("userId"), Some(&J::String(user)));
    }
}

#[test]
fn read_only_atomic_target_keeps_existing_error_and_bytes() {
    let f = Fixture::new();
    f.seed(&empty());
    let original = fs::metadata(f.current()).unwrap().permissions();
    let mut read_only = original.clone();
    read_only.set_readonly(true);
    fs::set_permissions(f.current(), read_only).unwrap();
    let before = fs::read(f.current()).unwrap();
    let result = f.call("PATCH", json!({"sidebarCollapsed":true}));
    fs::set_permissions(f.current(), original).unwrap();
    assert_eq!(
        result,
        json!({"status":500,"noStore":true,"body":{"ok":false,"error":"fs/permission_denied: EACCES: atomic target is read-only"}})
    );
    assert_eq!(fs::read(f.current()).unwrap(), before);
}

#[test]
fn hard_linked_atomic_target_keeps_shared_containment_error_and_bytes() {
    let f = Fixture::new();
    f.seed(&empty());
    let linked = f.0.join("other-link.json");
    fs::hard_link(f.current(), &linked).unwrap();
    let before = fs::read(f.current()).unwrap();
    assert_eq!(
        f.call("PATCH", json!({"sidebarCollapsed":true})),
        json!({"status":500,"noStore":true,"body":{"ok":false,"error":"fs/unexpected_link: `studio-ui-state.json` is not contained by the session root: path.hard_link (studio-ui-state.json) (codevalanche-contained-fs contract v1)"}})
    );
    assert_eq!(fs::read(f.current()).unwrap(), before);
    assert_eq!(fs::read(linked).unwrap(), before);
}

#[test]
fn immutable_node_invalid_payload_fixtures_match_native_issue_bodies() {
    let fixtures: Value = serde_json::from_str(include_str!("invalid-payloads.json"))
    .unwrap();
    let f = Fixture::new();
    for case in fixtures.as_array().unwrap() {
        let response = f.call("PATCH", case["body"].clone());
        assert_eq!(response["status"], case["status"], "{}", case["name"]);
        assert_eq!(response["body"], case["response"], "{}", case["name"]);
        assert_eq!(response["noStore"], true);
    }
}

#[test]
fn renderer_record_skips_proto_before_validation_and_refinement() {
    let f = Fixture::new();
    let result = handle(
        &f.0,
        "tenant",
        "user",
        "PATCH",
        r#"{"rendererPreferences":{"__proto__":42,"theme":"dark"}}"#,
        NOW,
    );
    assert_eq!(result["status"], 200);
    assert_eq!(
        result["body"]["studioUiState"]["rendererPreferences"],
        json!({"theme":"dark"})
    );
    assert_eq!(
        handle(
            &f.0,
            "tenant",
            "user",
            "PATCH",
            r#"{"rendererPreferences":{"__proto__":42}}"#,
            NOW
        ),
        invalid(
            json!([{"code":"custom","path":["rendererPreferences"],"message":"Unknown renderer preference."}]),
            true
        )
    );
}

#[test]
fn deeply_nested_unknown_fields_are_stripped_without_a_parser_depth_limit() {
    let f = Fixture::new();
    let raw = format!(
        "{{\"sidebarCollapsed\":true,\"future\":{}0{}}}",
        "[".repeat(20000),
        "]".repeat(20000)
    );
    let result = handle(&f.0, "tenant", "user", "PATCH", &raw, NOW);
    assert_eq!(result["status"], 200);
    assert_eq!(result["body"]["studioUiState"]["sidebarCollapsed"], true);
}

#[test]
fn patch_normalizes_known_fields_and_persists_complete_document() {
    let f = Fixture::new();
    let mut expected = empty();
    expected["lastModelPreference"] = json!({"modelId":"codex:gpt-6","reasoningEffort":"high"});
    expected["collapsedProjectIds"] = json!(["a", "b"]);
    expected["sidebarCollapsed"] = json!(false);
    expected["sidebarOrganizerState"] = json!("  {opaque}\n");
    expected["rendererPreferences"] = json!({"theme":"dark"});
    assert_eq!(f.call("PATCH", json!({"lastModelPreference":{"modelId":" \u{a0}\u{feff}codex:gpt-6\u{feff} ","reasoningEffort":" high ","unknown":true},"collapsedProjectIds":[" a ","b","a"],"sidebarCollapsed":false,"sidebarOrganizerState":"  {opaque}\n","rendererPreferences":{"theme":"dark"},"unknown":true})), success(expected.clone()));
    assert_eq!(f.call("GET", Value::Null), success(expected.clone()));
    assert_eq!(
        serde_json::from_str::<Value>(&fs::read_to_string(f.current()).unwrap()).unwrap(),
        expected
    );
}

#[test]
fn malformed_and_schema_failures_have_exact_distinct_cache_policy() {
    let f = Fixture::new();
    assert_eq!(
        handle(&f.0, "tenant", "user", "PATCH", "{", NOW),
        invalid(
            json!([{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]),
            false
        )
    );
    for body in [json!({}), json!({"future":true})] {
        assert_eq!(
            f.call("PATCH", body),
            invalid(
                json!([{"code":"custom","path":[],"message":"Studio UI state update must include at least one field."}]),
                true
            )
        );
    }
    assert_eq!(
        f.call("PATCH", Value::Null),
        invalid(
            json!([{"code":"invalid_type","path":[],"message":"Invalid input: expected object, received null"}]),
            true
        )
    );
    assert_eq!(
        f.call(
            "PATCH",
            json!({"lastModelPreference":{"modelId":" \u{feff}","reasoningEffort":" "}})
        ),
        invalid(
            json!([
                {"code":"too_small","path":["lastModelPreference","modelId"],"message":"Too small: expected string to have >=1 characters"},
                {"code":"too_small","path":["lastModelPreference","reasoningEffort"],"message":"Too small: expected string to have >=1 characters"}
            ]),
            true
        )
    );
    assert!(!f.0.exists());
}

#[test]
fn nullable_fields_clear_and_omitted_fields_persist() {
    let f = Fixture::new();
    f.call("PATCH",json!({"lastModelPreference":{"modelId":"model"},"collapsedProjectIds":["keep"],"sidebarCollapsed":true,"sidebarOrganizerState":"opaque","rendererPreferences":{"theme":"light","codevalanche.analytics.consent":"true"}}));
    let mut expected = empty();
    expected["collapsedProjectIds"] = json!(["keep"]);
    expected["rendererPreferences"] =
        json!({"codevalanche.analytics.consent":"true","codevalanche.analytics.installation":""});
    assert_eq!(f.call("PATCH",json!({"lastModelPreference":null,"sidebarCollapsed":null,"sidebarOrganizerState":null,"rendererPreferences":{"theme":null,"codevalanche.analytics.installation":""}})),success(expected));
}

#[test]
fn renderer_keys_use_unicode_regex_and_schema_caps_use_codepoints() {
    let f = Fixture::new();
    let key = format!("codevalanche-studio:pane-layout:v2:{}:c", "🚀".repeat(200));
    let mut prefs = serde_json::Map::new();
    prefs.insert(key.clone(), json!("panes"));
    prefs.insert(
        "codevalanche-studio:app-native-permission:v1: space :\n:codex".into(),
        json!("permission"),
    );
    let result=f.call("PATCH",json!({"lastModelPreference":{"modelId":"🚀".repeat(200),"reasoningEffort":"🚀".repeat(64)},"rendererPreferences":prefs}));
    assert_eq!(result["status"], 200);
    assert_eq!(
        result["body"]["studioUiState"]["rendererPreferences"][&key],
        "panes"
    );
    assert_eq!(f.call("PATCH",json!({"rendererPreferences":{"codevalanche-studio:pane-layout:v2:has\u{feff}space:c":"x"}})),invalid(json!([{"code":"custom","path":["rendererPreferences"],"message":"Unknown renderer preference."}]),true));
    assert_eq!(
        f.call(
            "PATCH",
            json!({"lastModelPreference":{"modelId":"🚀".repeat(201)}})
        ),
        invalid(
            json!([{"code":"too_big","path":["lastModelPreference","modelId"],"message":"Too big: expected string to have <=200 characters"}]),
            true
        )
    );
}

/// Each harness with permission modes of its own keeps the remembered one. The
/// list is the page's, so a harness added there cannot be forgotten here.
#[test]
fn every_harness_with_its_own_modes_keeps_its_remembered_mode() {
    let page = include_str!("../../../../../../lib/ai/codevalancheNativePermission.ts");
    let list = page.split_once("NATIVE_PERMISSION_HARNESS_IDS = [").unwrap().1.split_once(']').unwrap().0;
    let harnesses: Vec<&str> = list.split(',').map(|name| name.trim().trim_matches('"')).collect();
    assert!(harnesses.contains(&"gemini-cli"), "{harnesses:?}");
    for harness in harnesses {
        for place in ["app-native-permission:v1:tenant:user", "workspace-native-permission:v1:tenant:user:project:folder"] {
            let key = format!("codevalanche-studio:{place}:{harness}");
            let saved = Fixture::new().call("PATCH", json!({"rendererPreferences": {&key: "mode"}}));
            assert_eq!(saved["status"], 200, "{key}");
            assert_eq!(saved["body"]["studioUiState"]["rendererPreferences"][&key], "mode", "{key}");
        }
    }
}

#[test]
fn renderer_storage_cap_uses_utf16_and_keeps_existing_value() {
    let f = Fixture::new();
    let accepted = "🚀".repeat(16000);
    f.call("PATCH", json!({"rendererPreferences":{"theme":accepted}}));
    let result = f.call(
        "PATCH",
        json!({"rendererPreferences":{"theme":format!("{accepted}x")}}),
    );
    assert_eq!(result["status"], 200);
    assert_eq!(
        result["body"]["studioUiState"]["rendererPreferences"]["theme"],
        accepted
    );
}

#[test]
fn validation_bounds_issues_and_preserves_record_input_order() {
    let f = Fixture::new();
    let expected:Vec<Value>=(0..20).map(|i|json!({"code":"invalid_type","path":["collapsedProjectIds",i],"message":"Invalid input: expected string, received number"})).collect();
    assert_eq!(
        f.call("PATCH", json!({"collapsedProjectIds":vec![42;25]})),
        invalid(json!(expected), true)
    );
    let key = format!(
        "codevalanche-studio:app-native-permission:v1:{}:user:codex",
        "u".repeat(150)
    );
    let body = format!("{{\"rendererPreferences\":{{\"{key}\":42,\"theme\":false}}}}");
    assert_eq!(
        handle(&f.0, "tenant", "user", "PATCH", &body, NOW),
        invalid(
            json!([
                {"code":"invalid_type","path":["rendererPreferences",format!("{}…",&key[..100])],"message":"Invalid input: expected string, received number"},
                {"code":"invalid_type","path":["rendererPreferences","theme"],"message":"Invalid input: expected string, received boolean"}
            ]),
            true
        )
    );
}

#[test]
fn legacy_read_is_tolerant_and_current_presence_suppresses_fallback() {
    let f = Fixture::new();
    fs::create_dir_all(&f.0).unwrap();
    let legacy = json!({"schemaVersion":1,"tenantId":" tenant ","userId":"user","updatedAt":NOW,"rendererPreferences":{"theme":"light","unknown":"drop","codevalanche.analytics.consent":42,"codevalanche.analytics.installation":"x".repeat(32001)},"unknown":true});
    let legacy_path = f.0.join("studio-ui-state.json");
    fs::write(&legacy_path, legacy.to_string()).unwrap();
    let mut expected = empty();
    // A stored document without the descriptive choice reads without it.
    expected
        .as_object_mut()
        .unwrap()
        .remove("lastModelChoicePreference");
    expected["rendererPreferences"] = json!({"theme":"light"});
    assert_eq!(f.call("GET", Value::Null), success(expected));
    fs::create_dir_all(f.current().parent().unwrap()).unwrap();
    for bytes in [
        "{bad".to_owned(),
        " ".repeat(4 * 1024 * 1024 + 1),
        json!({"schemaVersion":2}).to_string(),
    ] {
        fs::write(f.current(), bytes).unwrap();
        assert_eq!(f.call("GET", Value::Null), success(empty()));
    }
    f.call("PATCH", json!({"sidebarCollapsed":true}));
    assert_eq!(
        fs::read_to_string(&legacy_path).unwrap(),
        legacy.to_string()
    );
}

#[test]
fn subject_mismatch_is_absent_and_write_rebinds_subject() {
    let f = Fixture::new();
    let mut doc = empty();
    doc["userId"] = json!("other");
    doc["sidebarCollapsed"] = json!(true);
    f.seed(&doc);
    assert_eq!(f.call("GET", Value::Null), success(empty()));
    let saved = f.call("PATCH", json!({"sidebarOrganizerState":"new"}));
    assert_eq!(
        saved["body"]["studioUiState"]["sidebarCollapsed"],
        Value::Null
    );
    assert_eq!(saved["body"]["studioUiState"]["userId"], "user");
}

#[test]
fn pane_cap_removes_before_insertion_and_respects_json_entry_order() {
    let f = Fixture::new();
    let mut doc = empty();
    let mut prefs = serde_json::Map::new();
    for i in 0..199 {
        prefs.insert(
            format!("codevalanche-studio:pane-layout:v2:ws:c{i}"),
            json!("old"),
        );
    }
    doc["rendererPreferences"] = Value::Object(prefs);
    f.seed(&doc);
    let raw = r#"{"rendererPreferences":{"codevalanche-studio:pane-layout:v2:ws:z":"first","codevalanche-studio:pane-layout:v2:ws:a":"second"}}"#;
    let result = handle(&f.0, "tenant", "user", "PATCH", raw, NOW);
    let prefs = &result["body"]["studioUiState"]["rendererPreferences"];
    assert_eq!(prefs["codevalanche-studio:pane-layout:v2:ws:z"], "first");
    assert!(prefs
        .get("codevalanche-studio:pane-layout:v2:ws:a")
        .is_none());
    let result=f.call("PATCH",json!({"rendererPreferences":{"codevalanche-studio:pane-layout:v2:ws:new":"new","codevalanche-studio:pane-layout:v2:ws:c0":null}}));
    assert_eq!(
        result["body"]["studioUiState"]["rendererPreferences"]
            ["codevalanche-studio:pane-layout:v2:ws:new"],
        "new"
    );
}

#[test]
fn concurrent_disjoint_patches_do_not_lose_preferences() {
    let f = Fixture::new();
    std::thread::scope(|scope| {
        for i in 0..24 {
            let root = &f.0;
            scope.spawn(move || {
        let body=json!({"rendererPreferences":{format!("codevalanche-studio:app-native-permission:v1:tenant:user{i}:codex"):"keep"}});
        assert_eq!(handle(root,"tenant","user","PATCH",&body.to_string(),NOW)["status"],200);
    });
        }
    });
    assert_eq!(
        f.call("GET", Value::Null)["body"]["studioUiState"]["rendererPreferences"]
            .as_object()
            .unwrap()
            .len(),
        24
    );
}

#[cfg(unix)]
#[test]
fn existing_private_directory_permissions_are_preserved() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    fs::create_dir_all(f.current().parent().unwrap()).unwrap();
    fs::set_permissions(
        f.current().parent().unwrap(),
        fs::Permissions::from_mode(0o750),
    )
    .unwrap();
    assert_eq!(
        f.call("PATCH", json!({"sidebarCollapsed":true}))["status"],
        200
    );
    assert_eq!(
        fs::metadata(f.current().parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o750
    );
}

#[cfg(unix)]
#[test]
fn reads_follow_symlinks_but_writes_refuse_links_and_preserve_permissions() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let f = Fixture::new();
    let outside = Fixture::new();
    fs::create_dir_all(&outside.0).unwrap();
    let outside_file = outside.0.join("state.json");
    fs::write(&outside_file, empty().to_string()).unwrap();
    fs::create_dir_all(f.current().parent().unwrap()).unwrap();
    symlink(&outside_file, f.current()).unwrap();
    assert_eq!(f.call("GET", Value::Null), success(empty()));
    assert_eq!(
        f.call("PATCH", json!({"sidebarCollapsed":true})),
        json!({"status":500,"noStore":true,"body":{"ok":false,"error":format!("Studio UI state resolves through a symlink or junction: {}",f.current().display())}})
    );
    assert_eq!(
        fs::read_to_string(&outside_file).unwrap(),
        empty().to_string()
    );
    fs::remove_file(f.current()).unwrap();
    assert_eq!(
        f.call("PATCH", json!({"sidebarCollapsed":true}))["status"],
        200
    );
    fs::set_permissions(
        f.current().parent().unwrap(),
        fs::Permissions::from_mode(0o750),
    )
    .unwrap();
    assert_eq!(
        f.call("PATCH", json!({"sidebarCollapsed":false}))["status"],
        200
    );
    assert_eq!(
        fs::metadata(f.current().parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o750
    );
}

#[test]
fn board_views_preference_is_kept_for_the_next_boot() {
    // 1.1.36, bug 5: List / Tiles on Projects, Missions and Tasks survives a restart.
    let f = Fixture::new();
    let value = r#"{"projects":"list","missions":"grid","tasks":"list"}"#;
    let result = f.call(
        "PATCH",
        json!({"rendererPreferences":{"codevalanche-studio:board-views:v1":value}}),
    );
    assert_eq!(result["status"], 200);
    assert_eq!(
        result["body"]["studioUiState"]["rendererPreferences"]["codevalanche-studio:board-views:v1"],
        value
    );
}

#[test]
fn project_panel_place_is_kept_for_the_next_boot() {
    // F01: a project's panel opens where it was left, also after a restart.
    let f = Fixture::new();
    let key = "codevalanche-studio:project-panel:v1";
    let value = r#"[["w1",{"destination":"threads","scope":"project","state":"working","model":null,"query":"","top":120,"row":null}]]"#;
    let result = f.call("PATCH", json!({"rendererPreferences":{key:value}}));
    assert_eq!(result["status"], 200);
    assert_eq!(result["body"]["studioUiState"]["rendererPreferences"][key], value);
}

#[test]
fn screen_reader_level_is_kept_for_the_next_boot() {
    // f72, 21 Nov 2026: how much the screen reader is told survives a restart.
    let f = Fixture::new();
    let result = f.call(
        "PATCH",
        json!({"rendererPreferences":{"codevalanche-studio:screen-reader-level:v1":"messages"}}),
    );
    assert_eq!(result["status"], 200);
    assert_eq!(
        result["body"]["studioUiState"]["rendererPreferences"]["codevalanche-studio:screen-reader-level:v1"],
        "messages"
    );
}

#[test]
fn error_report_preferences_are_kept_for_the_next_boot() {
    // 8 Nov 2026: the "Help improve the app" choice and the reports waiting for
    // a connection survive a restart; any other error-report key is refused.
    let f = Fixture::new();
    let queue = r#"[{"os":"windows 11","code":"AGENT_START_FAILED","screen":"new_task","step":"start_agent","ai":"codex","hour":"2026-11-08T20:00:00Z"}]"#;
    let result = f.call(
        "PATCH",
        json!({"rendererPreferences":{
            "codevalanche.error-reports.consent":"true",
            "codevalanche.error-reports.queue":queue,
            "codevalanche.error-reports.sent":"[]",
            "codevalanche.error-reports.last":"null"
        }}),
    );
    assert_eq!(result["status"], 200);
    let kept = &result["body"]["studioUiState"]["rendererPreferences"];
    assert_eq!(kept["codevalanche.error-reports.consent"], "true");
    assert_eq!(kept["codevalanche.error-reports.queue"], queue);
    let refused = f.call(
        "PATCH",
        json!({"rendererPreferences":{"codevalanche.error-reports.anything":"x"}}),
    );
    assert_ne!(refused["status"], 200);
}

#[test]
fn reading_positions_are_a_durable_renderer_preference() {
    // Maintainer, 25 Nov 2026 (drum-30 step 4): the place in each conversation survives a restart.
    let f = Fixture::new();
    let value = r#"[["w:c",{"scrollTop":5324,"distanceFromBottom":10,"anchorMessageId":"m1","totalTurns":2,"followingEnd":false}]]"#;
    let result = f.call("PATCH", json!({"rendererPreferences":{"codevalanche-studio:reading-positions:v1":value}}));
    assert_eq!(result["status"], 200);
    assert_eq!(result["body"]["studioUiState"]["rendererPreferences"]["codevalanche-studio:reading-positions:v1"], value);
}

#[test]
fn every_durable_key_the_renderer_announces_is_accepted() {
    // 25 Nov 2026: the left bar's width and the archived project chats were on the renderer's list
    // but not here, so the app answered 400 and both were lost at the next start. The two lists
    // must stay the same.
    let ts = include_str!("../../../../../../lib/codevalanche/studio/studioUiStateDocument.ts");
    let start = ts.find("export const STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS = [").expect("list start");
    let end = start + ts[start..].find("] as const").expect("list end");
    let mut keys = Vec::new();
    for line in ts[start..end].lines().skip(1) {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix('"') {
            keys.push(rest.split('"').next().unwrap().to_string());
        }
    }
    assert!(keys.len() >= 30, "the list was read ({} keys)", keys.len());
    let missing: Vec<&String> = keys.iter().filter(|key| !renderer_key(&units(key))).collect();
    assert!(missing.is_empty(), "keys the renderer keeps but the app refuses: {missing:?}");
}

// Ș6 (28 Nov 2026): one unreadable field made the next change of any setting write a fresh
// document over every other one (theme, pane layouts, collapsed projects, model choice).
#[test]
fn s6_one_unreadable_field_does_not_take_the_other_settings_with_the_next_change() {
    let f = Fixture::new();
    let mut stored = empty();
    stored["collapsedProjectIds"] = json!(["a"]);
    stored["rendererPreferences"] = json!({"theme":"dark"});
    stored["lastModelPreference"] = json!({"modelId":"codex:gpt-6","reasoningEffort":"high"});
    stored["sidebarOrganizerState"] = json!(5);
    f.seed(&stored);
    let mut expected = empty();
    expected["collapsedProjectIds"] = json!(["a"]);
    expected["rendererPreferences"] = json!({"theme":"dark"});
    expected["lastModelPreference"] = json!({"modelId":"codex:gpt-6","reasoningEffort":"high"});
    expected["sidebarCollapsed"] = json!(true);
    assert_eq!(f.call("PATCH", json!({"sidebarCollapsed":true})), success(expected.clone()));
    assert_eq!(f.call("GET", Value::Null), success(expected));
}

#[test]
fn save_never_acknowledges_a_document_the_reader_will_discard() {
    let f = Fixture::new();
    let mut previous = empty();
    previous["sidebarCollapsed"] = json!(true);
    f.seed(&previous);
    let mut prefs = serde_json::Map::new();
    for index in 0..140 {
        prefs.insert(
            format!("codevalanche-studio:pane-layout:v2:ws:c{index}"),
            json!("x".repeat(31000)),
        );
    }
    let result = f.call("PATCH", json!({"rendererPreferences":prefs}));
    assert_eq!(result["status"], 500);
    assert_eq!(f.call("GET", Value::Null), success(previous));
}

#[test]
fn save_never_replaces_unreadable_or_future_preferences_with_defaults() {
    let f = Fixture::new();
    f.seed(&empty());
    for bytes in [
        br#"{"schemaVersion":2,"future":"kept"}"#.to_vec(),
        br#"{"schemaVersion":1,"incomplete":"#.to_vec(),
        vec![b' '; MAX_DOCUMENT_BYTES as usize + 1],
    ] {
        fs::write(f.current(), &bytes).unwrap();
        assert_eq!(f.call("PATCH", json!({"sidebarCollapsed":true}))["status"], 500);
        assert!(fs::read(f.current()).unwrap() == bytes);
    }
}

#[cfg(windows)]
#[test]
fn save_keeps_hidden_preference_attribute_and_unicode_path() {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let root = Fixture::new();
    let f = Fixture(root.0.join("temă privată"));
    fs::create_dir_all(f.current().parent().unwrap()).unwrap();
    let mut file = fs::OpenOptions::new().write(true).create_new(true).attributes(2)
        .open(f.current()).unwrap();
    std::io::Write::write_all(&mut file, empty().to_string().as_bytes()).unwrap();
    drop(file);
    let saved = f.call("PATCH", json!({"sidebarCollapsed":true}));
    assert_eq!(saved["status"], 200);
    assert_eq!(fs::metadata(f.current()).unwrap().file_attributes() & 2, 2);
    assert_eq!(f.call("GET", Value::Null), saved);
}

mod save_process_tests { include!("save_process_tests.rs"); }
/// Audit 6, point 4: a page that closed sent B without waiting for A, and A
/// arrived last.
#[test]
fn an_older_save_that_arrives_last_does_not_replace_the_newer_one() {
    const PINS: &str = "codevalanche-studio:pinned-projects:v1";
    const ICONS: &str = "codevalanche-studio:project-icons:v1";
    let f = Fixture::new();
    let save = |writer: &str, preferences: Value, revisions: Value| {
        let answer = f.call("PATCH", json!({"rendererPreferences": preferences,
            "writeOrder": {"writer": writer, "revisions": revisions}}));
        assert_eq!(answer["status"], 200);
        answer["body"]["studioUiState"]["rendererPreferences"].clone()
    };
    save("page", json!({PINS: "[\"A\",\"B\"]"}), json!({PINS: 7}));
    // The older save still brings what only it carries.
    let kept = save("page", json!({PINS: "[\"A\"]", ICONS: "{}"}), json!({PINS: 6, ICONS: 5}));
    assert_eq!(kept, json!({PINS: "[\"A\",\"B\"]", ICONS: "{}"}));
    // Nothing left of it: the document stays, and the answer is what is saved.
    assert_eq!(save("page", json!({PINS: null}), json!({PINS: 6})), kept);
    assert_eq!(f.call("GET", Value::Null)["body"]["studioUiState"]["rendererPreferences"], kept);
    // The same save again, a newer one, another installation's count and a save without numbers.
    save("page", json!({PINS: "[\"same\"]"}), json!({PINS: 7}));
    save("page", json!({PINS: "[\"newer\"]"}), json!({PINS: 8}));
    assert_eq!(save("other", json!({PINS: "[\"other\"]"}), json!({PINS: 1}))[PINS], "[\"other\"]");
    let plain = f.call("PATCH", json!({"rendererPreferences": {PINS: "[]"}, "writeOrder": "unreadable"}));
    assert_eq!(plain["body"]["studioUiState"]["rendererPreferences"][PINS], "[]");
}

#[test]
fn the_sidebar_and_another_profile_keep_their_own_order() {
    let (f, other) = (Fixture::new(), Fixture::new());
    let save = |f: &Fixture, state: &str, revision: u64| {
        f.call("PATCH", json!({"sidebarOrganizerState": state,
            "writeOrder": {"writer": "page", "revisions": {"sidebarOrganizerState": revision}}}))
            ["body"]["studioUiState"]["sidebarOrganizerState"].clone()
    };
    assert_eq!(save(&f, "B", 2), "B");
    assert_eq!(save(&f, "A", 1), "B");
    assert_eq!(save(&other, "A", 1), "A");
}
