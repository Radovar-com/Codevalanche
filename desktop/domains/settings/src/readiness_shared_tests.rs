//! The same cases as tests/contracts/shared-calculations.test.mts.
use super::{project, NoRuntimeEvidence, RuntimeProviderStatus};
use serde_json::{json, Value};

fn cases(text: &str) -> Vec<Value> {
    serde_json::from_str(text).unwrap()
}

#[test]
fn a_provider_is_ready_or_refused_for_the_same_reason_as_on_the_screen() {
    for case in cases(include_str!("../../../../tests/fixtures/contracts/shared-calculations/provider-readiness.json")) {
        let id = case["providerId"].clone();
        let mut row = case["preference"].clone();
        row["providerId"] = id.clone();
        let statuses: Vec<RuntimeProviderStatus> = case["status"]
            .as_object()
            .map(|_| {
                let mut status = case["status"].clone();
                status["providerId"] = id;
                serde_json::from_value(status).unwrap()
            })
            .into_iter()
            .collect();
        let settings = json!({"providers": [row]}).into();
        let shown: Value = project(&settings, &NoRuntimeEvidence, false, &statuses).to_serde_lossy();
        let shown = &shown[0];
        assert_eq!(
            json!({"status": shown["status"], "message": shown["message"], "kind": shown["connection"]["kind"]}),
            case["expect"],
            "{case}"
        );
    }
}

#[test]
fn the_saved_local_model_roles_are_the_ones_the_screen_reads() {
    for case in cases(include_str!("../../../../tests/fixtures/contracts/shared-calculations/local-model-roles.json")) {
        assert_eq!(crate::normalize::roles(&case["input"].clone().into()).to_serde_lossy(), case["roles"]);
    }
}
