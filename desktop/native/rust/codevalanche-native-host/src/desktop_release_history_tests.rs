use super::*;
#[test]
fn utf16_truncation_keeps_a_lone_high_surrogate() {
    let raw = units_string(&"a🧊".encode_utf16().collect::<Vec<_>>());
    let cut: String = raw.chars().take(2).collect();
    assert_eq!(js_json::stringify(&string(&cut), false), "\"a\\ud83e\"")
}
/// Audit 23 Nov 2026: test builds are written `## v1.1.71.3`. The heading
/// read only three numbers, so 1.1.71.3 collided with 1.1.71 and the whole
/// history was refused (About showed none, HTTP 422).
#[test]
fn test_build_headings_with_four_numbers_are_their_own_versions() {
    let changelog = "## v1.1.71.3 — 2026-11-19\n### Bug Fixes\n- three\n\n## v1.1.71.10 — 2026-11-20\n- ten\n\n## v1.1.71 — 2026-11-18\n- release\n";
    let entries = parse_history(changelog, &json!({}));
    let versions: Vec<String> = entries
        .iter()
        .map(|entry| {
            let text = js_json::stringify(entry, false);
            let start = text.find("\"version\":\"").unwrap() + 11;
            text[start..start + text[start..].find('"').unwrap()].to_owned()
        })
        .collect();
    assert_eq!(versions, ["1.1.71.10", "1.1.71.3", "1.1.71"]);
}
#[test]
fn date_snapshot_refuses_incomplete_primitive_results() {
    let snapshot =
        json!({"status":200,"bodyJson":"{}","dateCandidateCounts":{"install":1,"checks":0}});
    assert_eq!(
        finalize_date_snapshot(
            &json!({"snapshot":snapshot,"dateValidity":{"install":[],"checks":[]}})
        )["protocolError"],
        "invalid_release_date_snapshot"
    );
}
#[test]
fn date_snapshot_applies_collection_policy_without_filesystem_access() {
    let snapshot = json!({"status":200,"bodyJson":"{\"ok\":true,\"updateAudit\":[{}],\"updateAuditState\":\"unavailable\",\"updateAuditRetention\":{},\"updateChecks\":[{}],\"updateChecksState\":\"ready\"}","dateCandidateCounts":{"install":1,"checks":1}});
    let result = finalize_date_snapshot(
        &json!({"snapshot":snapshot,"dateValidity":{"install":[false],"checks":[true]}}),
    );
    let body: Value = serde_json::from_str(result["bodyJson"].as_str().unwrap()).unwrap();
    assert_eq!(body["updateAuditState"], "invalid");
    assert_eq!(body["updateChecksState"], "ready");
    assert!(body.get("updateAuditRetention").is_none());
}

#[test]
fn release_history_reports_test_build_display_versions() {
    let cwd = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    assert!(cwd.join("CHANGELOG.md").is_file());
    for (raw, release, display) in [
        ("1.1.77+27", "1.1.77", Some("1.1.77.27")),
        ("v1.1.77-stable-0123456789ab+27", "1.1.77", Some("1.1.77.27")),
        ("1.1.77-stable-0123456789ab", "1.1.77", None),
        ("1.1.77+sha.fixture", "1.1.77", None),
        ("1.1.77+00027", "1.1.77", None),
    ] {
        let response = handle(&json!({"cwd":cwd,"currentVersion":raw}));
        assert_eq!(response["status"], 200, "{raw}");
        let body: Value = serde_json::from_str(response["bodyJson"].as_str().unwrap()).unwrap();
        assert_eq!(body["currentVersion"], release, "{raw}");
        assert_eq!(body.get("displayVersion").and_then(Value::as_str), display, "{raw}");
    }
}
