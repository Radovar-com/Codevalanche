use codevalanche_settings_domain::{
    default_settings, export_settings, merge_settings, parse_settings, revision,
};
use serde_json::Value;

fn oracle() -> Value {
    serde_json::from_str(include_str!("fixtures/oracle.json")).unwrap()
}

#[test]
fn default_export_keeps_node_json_bytes_and_revision() {
    let expected = oracle();
    assert_eq!(default_settings(), expected["defaults"]);
    assert_eq!(
        export_settings(&default_settings()),
        expected["defaultExport"]
    );
}

#[test]
fn parsing_normalizes_and_redacts_the_node_contract() {
    for case in oracle()["cases"].as_array().unwrap() {
        let parsed = parse_settings(&case["input"].to_string());
        assert_eq!(
            parsed.is_ok(),
            case["ok"].as_bool().unwrap(),
            "{}: {parsed:?}",
            case["name"]
        );
        if let Err(error) = &parsed {
            assert_eq!(error, case["error"].as_str().unwrap(), "{}", case["name"]);
        }
        if let Ok(parsed) = parsed {
            assert_eq!(
                parsed.settings, case["settings"],
                "{} settings",
                case["name"]
            );
            let actual = export_settings(&parsed.settings);
            let expected = case["export"].as_str().unwrap();
            if actual != expected {
                let mismatch = actual
                    .lines()
                    .zip(expected.lines())
                    .enumerate()
                    .find(|(_, (a, b))| a != b);
                panic!("{} export mismatch: {:?}", case["name"], mismatch);
            }
            assert_eq!(
                revision(&parsed.settings),
                case["revision"],
                "{} revision",
                case["name"]
            );
            assert_eq!(
                serde_json::to_value(parsed.warnings).unwrap(),
                case.get("warnings")
                    .cloned()
                    .unwrap_or(serde_json::json!([])),
                "{} warnings",
                case["name"]
            );
        }
    }
}

#[test]
fn legacy_self_merge_keeps_node_order_for_missing_model_id_and_favorites() {
    let mut legacy = default_settings();
    let fields = legacy.as_object_mut().unwrap();
    fields.shift_remove("defaultModelId");
    fields.shift_remove("modelFavorites");
    let parsed = parse_settings(&legacy.to_string()).unwrap().settings;

    // The TS merge materializes the model slot before synthesized favorites.
    let mut expected = parsed.clone();
    expected.as_object_mut().unwrap().insert("defaultModelId".into(), Value::Null);
    let merged = merge_settings(&parsed, &parsed).unwrap();
    assert_eq!(export_settings(&merged), export_settings(&expected));
}

#[test]
fn omitted_import_fields_and_secret_references_survive_merge() {
    let case = &oracle()["merge"];
    let merged = merge_settings(&case["current"], &case["imported"]).unwrap();
    assert_eq!(merged, case["settings"]);
    assert_eq!(export_settings(&merged), case["export"]);
    assert_eq!(revision(&merged), case["revision"]);
}

#[test]
fn canonical_identity_wins_over_alias_and_replaces_legacy_alias_rows() {
    for case in oracle()["merges"].as_array().unwrap() {
        let actual = merge_settings(&case["current"], &case["imported"]).unwrap();
        assert_eq!(actual, case["settings"], "{}", case["name"]);
        assert_eq!(export_settings(&actual), case["export"], "{}", case["name"]);
    }
}

#[test]
fn validation_preserves_public_field_diagnostics_before_normalization() {
    for case in oracle()["validations"].as_array().unwrap() {
        let actual = codevalanche_settings_domain::validate_settings(&case["input"]);
        assert_eq!(
            actual.is_ok(),
            case["expected"]["valid"].as_bool().unwrap(),
            "{}: {:?}",
            case["name"],
            actual
        );
        if let Err(error) = actual {
            assert_eq!(
                error,
                case["expected"]["errors"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap())
                    .collect::<Vec<_>>()
                    .join(", "),
                "{}",
                case["name"]
            );
        }
    }
}
