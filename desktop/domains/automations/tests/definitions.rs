use codevalanche_automations_domain::{
    capture_definition, create_definition, patch_definition, permission_valid, Workspace,
};
use serde_json::json;
use std::path::PathBuf;

fn workspace() -> Workspace {
    Workspace {
        id: "w".into(),
        root: "C:/test-workspace".into(),
        metadata_root: PathBuf::from("C:/test-metadata"),
        time_zone: "Europe/Helsinki".into(),
    }
}
fn draft() -> serde_json::Value {
    json!({"name":"  Job  ","instructions":" \r\nexact prompt λ\r\n  ","modelId":"codex:model","connectionId":"exact-account","harnessId":"codex","nativePermission":{"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}},"trigger":{"type":"schedule","preset":"daily","time":"9:30"},"unrecognizedFutureField":42})
}

#[test]
fn prompt_bytes_survive_and_unknown_edge_fields_are_allowed() {
    let a = create_definition(&workspace(), &draft(), &[], 1_800_000_000_000).unwrap();
    assert_eq!(a.instructions, " \r\nexact prompt λ\r\n  ");
    assert_eq!(a.name, "Job");
    assert!(a.enabled);
    assert_eq!(
        capture_definition(&a).unwrap()["instructions"],
        a.instructions
    );
}

#[test]
fn exact_binding_edit_invalidates_permission_and_pause_does_not_change_revision() {
    let a = create_definition(&workspace(), &draft(), &[], 1_800_000_000_000).unwrap();
    let pause = patch_definition(
        &a,
        &json!({"enabled":false,"description":"note"}),
        1_800_000_000_001,
    )
    .unwrap();
    assert_eq!(pause.revision, 1);
    let edited = patch_definition(
        &a,
        &json!({"connectionId":"other-account"}),
        1_800_000_000_002,
    )
    .unwrap();
    assert!(!edited.enabled);
    assert!(edited.native_permission.is_none());
    assert_eq!(edited.revision, 2);
    assert!(patch_definition(
        &a,
        &json!({"connectionId":"other-account","enabled":true}),
        1_800_000_000_003
    )
    .is_err());
}

#[test]
fn policies_are_clamped_and_invalid_schedule_fails() {
    let mut d = draft();
    d["retryPolicy"] =
        json!({"strategy":"exponential","maxAttempts":900,"baseDelayMs":-1,"maxDelayMs":2});
    let a = create_definition(&workspace(), &d, &[], 1_800_000_000_000).unwrap();
    assert_eq!(a.retry_policy.max_attempts, 10);
    assert_eq!(a.retry_policy.base_delay_ms, 1000);
    assert_eq!(a.retry_policy.max_delay_ms, 1000);
    d["trigger"]["time"] = json!("99:99");
    assert!(create_definition(&workspace(), &d, &[], 1_800_000_000_000).is_err());
    assert!(!permission_valid(Some("unknown"), None));
}

#[test]
fn romanian_slug_uses_existing_nfkd_normalization() {
    let mut d = draft();
    d["name"] = json!("Rămână și știri");
    let a = create_definition(&workspace(), &d, &[], 1_800_000_000_000).unwrap();
    assert_eq!(a.slug, "ramana-si-stiri");
}

#[test]
fn claude_model_argument_validation_matches_incumbent_store() {
    let mut d = draft();
    for model in [
        "anthropic-cli:-flag",
        "claude:bad model",
        "claude-cli:bad\nmodel",
    ] {
        d["modelId"] = json!(model);
        assert_eq!(
            create_definition(&workspace(), &d, &[], 1_800_000_000_000)
                .unwrap_err()
                .code,
            "claude_model_id_invalid"
        );
    }
    d["modelId"] = json!("other:opaque model");
    assert!(create_definition(&workspace(), &d, &[], 1_800_000_000_000).is_ok());
}
