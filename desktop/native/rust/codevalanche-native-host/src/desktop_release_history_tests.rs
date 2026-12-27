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
        .into_iter()
        .map(|entry| {
            let text = js_json::stringify(&entry.write(), false);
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

#[test]
fn information_history_body() {
    let shape = History::schema();
    let sample = |status| {
        let entries = if status == 200 {
            parse_history("## v1.1.90.4\n### Fixes\n> Important", &json!({}))
        } else { vec![] };
        let audit = match status {
            200 => Some((VerifiedRows(vec![]), AuditState::Ready, Some(Retention {
                first: None, last: None, pruned: false, omitted: 0, limit: AUDIT_WINDOW,
            }))),
            422 => Some((VerifiedRows(vec![]), AuditState::Invalid, None)),
            _ => None,
        };
        let checks = audit.as_ref().map(|_| (VerifiedRows(vec![]), AuditState::Unavailable));
        let (http, body) = history_body("1.1.90", (status == 200).then_some("4"),
            entries, status != 503, audit, checks);
        (http, serde_json::from_str::<Value>(&body).unwrap())
    };
    let mut total = 0;
    let mut variants = serde_json::Map::new();
    for (status, members, error) in [
        (200, 26, Value::Null), (422, 9, json!("release_history_invalid")),
        (503, 5, json!("release_history_unavailable")),
    ] {
        let body = sample(status).1;
        assert_eq!(body["ok"], status == 200);
        assert_eq!(body["statusCode"], status);
        assert_eq!(body["error"], error);
        // Specialize the same writer by its observed result, without
        // duplicating the object layout or the status / error mapping.
        let mut branch = shape.clone();
        for key in ["ok", "statusCode", "error"] {
            branch["properties"][key] = json!({"const":body[key]});
        }
        total += wire::verify_message("history", status, branch.clone(), members, || sample(status));
        variants.insert(status.to_string(), branch);
        assert_eq!(body.get("displayVersion").is_some(), status == 200);
        assert_eq!(body.get("updateAuditRetention").is_some(), status == 200);
        assert_eq!(body.get("updateChecks").is_some(), status != 503);
    }
    assert_eq!(total, 123);
    let ok = sample(200).1;
    assert_eq!(ok["entries"][0]["sections"][0]["items"][0]["tone"], "warning");
    assert_eq!(ok["displayVersion"], "1.1.90.4");
    let cut = units_string(&[0xd83e]);
    assert!(history_body(&cut, None, vec![], false, None, None).1.contains(r"\ud83e"));
    println!("\nCV_INFO_BODY {}", json!({"id":"history","responses":variants,"mutations":total,"limits":{
        "entries":MAX_HISTORY,"sections":MAX_SECTIONS,"items":MAX_ITEMS,"itemUtf16":MAX_ITEM_UNITS,
        "changelogUtf16":MAX_CHANGELOG_UNITS,"generatedUtf16":MAX_GENERATED_UNITS,"auditRows":AUDIT_WINDOW
    }}));
}
