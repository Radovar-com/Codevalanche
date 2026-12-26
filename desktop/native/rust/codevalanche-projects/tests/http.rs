use codevalanche_projects::{http, ProjectsContext, ProjectsError};
use serde_json::json;
#[test]
fn every_mandatory_route_resolves_to_a_native_in_process_owner() {
    // The FN-1 routes as the Node route modules declared them before L9b removed them.
    const MANDATORY: &[&str] = &[
        "/api/codevalanche-desktop/folders",
        "/api/codevalanche-desktop/onboarding",
        "/api/codevalanche-desktop/session-recovery",
        "/api/codevalanche-desktop/session-recovery/continue",
        "/api/codevalanche-desktop/session-recovery/end-run",
        "/api/codevalanche-desktop/session-recovery/snapshot",
        "/api/codevalanche/activity-inbox",
        "/api/codevalanche/unread-notifications",
        "/api/codevalanche/workspaces",
        "/api/codevalanche/workspaces/[workspaceId]",
        "/api/codevalanche/workspaces/[workspaceId]/compare",
        "/api/codevalanche/workspaces/[workspaceId]/compare/selective-apply",
        "/api/codevalanche/workspaces/[workspaceId]/files",
        "/api/codevalanche/workspaces/[workspaceId]/files/operation",
        "/api/codevalanche/workspaces/[workspaceId]/files/status",
        "/api/codevalanche/workspaces/[workspaceId]/git",
        "/api/codevalanche/workspaces/[workspaceId]/search-replace",
        "/api/codevalanche/workspaces/[workspaceId]/snapshots",
        "/api/codevalanche/workspaces/[workspaceId]/snapshots/[snapshotId]",
        "/api/codevalanche/workspaces/[workspaceId]/studio-files",
        "/api/codevalanche/workspaces/[workspaceId]/studio-panels",
        "/api/codevalanche/workspaces/[workspaceId]/studio-ui-state",
        "/api/readiness",
    ];
    // The 23 mandatory FN-1 routes plus `claude-settings-trust` (FN-3 L1).
    assert_eq!(http::ROUTES.len(), 24);
    assert!(http::route_for("/api/codevalanche/workspaces/cws_fixture/claude-settings-trust").is_some());
    for path in MANDATORY {
        let path = path
            .replace("[workspaceId]", "cws_fixture")
            .replace("[snapshotId]", "cwsn_fixture");
        let route = http::route_for(&path).expect(&path);
        assert!(!route.definition.methods.is_empty());
    }
    assert!(http::route_for("/api/codevalanche/workspaces/cws_fixture/agent").is_none());
    assert!(
        http::route_for("/api/codevalanche/workspaces/cws_fixture/files/unregistered").is_none()
    );
}
#[test]
fn native_route_permissions_match_the_existing_session_boundary() {
    let route = http::route_for("/api/codevalanche/workspaces/cws_fixture/files").unwrap();
    assert_eq!(route.definition.action("GET"), Some("workspace.read"));
    assert_eq!(route.definition.action("PUT"), Some("workspace.edit"));
    assert_eq!(route.definition.action("DELETE"), None);
    let route = http::route_for("/api/codevalanche-desktop/session-recovery/continue").unwrap();
    assert_eq!(route.definition.action("POST"), Some("agent.run"));
}
#[test]
fn error_envelopes_keep_optional_codes_and_conflict_details_without_overwriting_identity() {
    let response = http::error_response(
        ProjectsError::new(409, "", "changed").with_details(json!({"plan":{"id":"p"}})),
    );
    assert_eq!(response.status, 409);
    assert_eq!(
        response.body,
        json!({"ok":false,"error":"changed","plan":{"id":"p"}})
    );
    let response = http::error_response(ProjectsError::new(403, "path_protected", "refused"));
    assert_eq!(
        response.body,
        json!({"ok":false,"error":"refused","code":"path_protected"})
    );
}
#[test]
fn route_adapters_publish_only_original_public_error_fields() {
    for (path, code) in [
        (
            "/api/codevalanche/workspaces/fixture/files/status",
            "invalid_request",
        ),
        ("/api/codevalanche/workspaces/fixture/files", "io_error"),
        (
            "/api/codevalanche/workspaces/fixture/studio-ui-state",
            "invalid_json",
        ),
        (
            "/api/codevalanche/workspaces/fixture/compare/selective-apply",
            "stale_diff",
        ),
    ] {
        let route = http::route_for(path).unwrap();
        let r = http::route_error_response(&route, "GET", ProjectsError::new(409, code, "fixture"));
        assert_eq!(r.body, json!({"ok":false,"error":"fixture"}), "{path}");
    }
    let route = http::route_for("/api/codevalanche/workspaces/fixture/snapshots/snapshot").unwrap();
    let conflict = json!({"code":"snapshot_restore_conflicts_unreviewed","reason":"fixture","reviewedConflictAuthority":{}});
    let r = http::route_error_response(
        &route,
        "POST",
        ProjectsError::new(409, "snapshot_restore_conflicts_unreviewed", "fixture")
            .with_details(json!({"conflict":conflict})),
    );
    assert_eq!(
        r.body,
        json!({"ok":false,"error":"fixture","conflict":conflict})
    );
}
#[test]
fn a_refused_file_write_keeps_its_reason_code() {
    for (path, method) in [
        ("/api/codevalanche/workspaces/fixture/files", "PUT"),
        ("/api/codevalanche/workspaces/fixture/files/operation", "POST"),
    ] {
        let route = http::route_for(path).unwrap();
        for code in http::FILE_WRITE_REFUSAL_CODES {
            let r = http::route_error_response(&route, method, ProjectsError::new(409, code, "fixture"));
            assert_eq!(r.body, json!({"ok":false,"code":code,"error":"fixture"}), "{method} {path}");
        }
        let r = http::route_error_response(&route, method, ProjectsError::new(500, "io_error", "fixture"));
        assert_eq!(r.body, json!({"ok":false,"error":"fixture"}), "{method} {path}");
    }
}
#[test]
fn a_refused_project_deletion_keeps_its_reason_code() {
    let route = http::route_for("/api/codevalanche/workspaces/fixture").unwrap();
    let r = http::route_error_response(
        &route,
        "DELETE",
        ProjectsError::new(409, "project_delete_running", "project_delete_running"),
    );
    assert_eq!(r.body["code"], json!("project_delete_running"));
    let r = http::route_error_response(&route, "DELETE", ProjectsError::new(500, "io_error", "fixture"));
    assert_eq!(r.body, json!({"ok":false,"error":"fixture"}));
}
#[test]
fn native_http_encoder_uses_javascript_numbers_and_suppresses_empty_responses() {
    let response = http::NativeResponse::json(
        200,
        json!({"fraction":1.0,"negativeZero":-0.0,"large":1e20}),
    );
    assert_eq!(
        String::from_utf8(response.encoded_body()).unwrap(),
        "{\"fraction\":1,\"negativeZero\":0,\"large\":100000000000000000000}"
    );
    let mut head = http::NativeResponse::json(200, json!({"secret":"never encoded"}));
    head.suppress_body = true;
    assert!(head.encoded_body().is_empty());
    assert!(http::NativeResponse::empty(204).encoded_body().is_empty());
}
#[test]
fn readiness_reports_every_original_security_check_with_the_native_storage_probe() {
    let parent = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let d = tempfile::tempdir_in(parent).unwrap();
    let c = ProjectsContext {
        storage_root: d.path().join("Projects"),
        profile_dir: d.path().join("profile"),
        home_dir: d.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-dev".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    };
    let facts = http::ReadinessFacts {
        development: true,
        identity_adapter: "local-dev".into(),
        allow_local_dev: true,
        enterprise_required: false,
        enterprise_secret_present: false,
        durable_audit_sink: false,
    };
    let response = http::readiness_response(&c, &facts);
    assert_eq!(response.status, 200);
    assert_eq!(response.body["checks"].as_array().unwrap().len(), 5);
    assert_eq!(
        response.body["checks"][0],
        json!({"name":"workspace_storage","status":"pass"})
    );
    assert!(c.storage_root.exists());
    let facts = http::ReadinessFacts {
        development: false,
        identity_adapter: "local-dev".into(),
        allow_local_dev: true,
        enterprise_required: true,
        enterprise_secret_present: false,
        durable_audit_sink: false,
    };
    assert_eq!(http::readiness_response(&c, &facts).status, 503);
}
