use super::*;
use serde_json::{json, Value};
#[cfg(feature = "local-ai")]
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
mod oracle {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-wire-oracle-data.rs"
    ));
}
fn corpus() -> Value {
    serde_json::from_str(oracle::ORIGINAL_WIRE_JSON).unwrap()
}
#[test]
fn explicitly_approved_utf16_policy_rejects_lone_surrogates_on_every_json_body_owner() {
    assert_eq!(
        parse_node_json(r#"{"alias":"\ud83d\ude00"}"#).unwrap()["alias"],
        "😀"
    );
    assert_eq!(
        parse_node_json(r#"{"alias":"\\ud800"}"#).unwrap()["alias"],
        "\\ud800"
    );
    for route in crate::routes::ROUTES {
        for method in route
            .methods
            .iter()
            .copied()
            .filter(|method| reads_body(route.path, method))
        {
            for body in [
                br#"{"alias":"\ud800"}"#.as_slice(),
                br#"{"\udc00":true}"#.as_slice(),
            ] {
                let input = WireRequest {
                    method,
                    path: route.path,
                    raw_query: "",
                    headers: &[],
                    body,
                };
                match decode(&input) {
                    Err(DecodeError::Response(response)) => {
                        assert_eq!(response.status, 400, "{} {method}", route.path)
                    }
                    _ => panic!(
                        "invalid UTF16 was not explicitly refused: {} {method}",
                        route.path
                    ),
                }
            }
        }
    }
}
fn raw(spec: &Value) -> Vec<u8> {
    use base64::Engine;
    if let Some(value) = spec["base64"].as_str() {
        return base64::engine::general_purpose::STANDARD
            .decode(value)
            .unwrap();
    }
    (spec["repeat"]
        .as_str()
        .unwrap_or("")
        .repeat(spec["count"].as_u64().unwrap_or(0) as usize)
        + spec["text"].as_str().unwrap_or(""))
    .into_bytes()
}

#[test]
fn wire_all_routes_preserve_get_head_and_unsupported_method_dispatch() {
    for route in corpus()["routes"].as_array().unwrap() {
        let path = format!("/api/codevalanche-desktop/{}", route.as_str().unwrap());
        for method in ["GET", "HEAD", "PUT", "OPTIONS"] {
            let request = decode(&WireRequest {
                method,
                path: &path,
                raw_query: "x=first&x=last",
                headers: &[],
                body: b"{",
            })
            .unwrap();
            assert_eq!(request.method, method);
            assert_eq!(request.path, path);
            assert!(request.body.is_null());
            assert_eq!(request.query["x"], "first");
        }
    }
    let request = decode(&WireRequest {
        method: "POST",
        path: "/api/codevalanche-desktop/providers/qualification",
        raw_query: "",
        headers: &[],
        body: b"{",
    })
    .unwrap();
    assert!(request.body.is_null());
    assert!(matches!(
        decode(&WireRequest {
            method: "POST",
            path: "/api/outside",
            raw_query: "",
            headers: &[],
            body: &[]
        }),
        Err(DecodeError::NotOwned)
    ));
}
#[test]
fn wire_raw_limits_are_available_to_131_without_reserializing_json() {
    assert_eq!(
        body_limit("/api/codevalanche-desktop/plugins"),
        Some(1048576)
    );
    assert_eq!(body_limit("/api/codevalanche-desktop/supabase"), Some(4096));
    assert_eq!(body_limit("/api/codevalanche-desktop/local-ai"), None);
    assert_eq!(body_limit("/api/creator-desktop/plugins"), Some(1048576));
    let request = decode(&WireRequest {
        method: "POST",
        path: "/api/creator-desktop/connectors",
        raw_query: "",
        headers: &[],
        body: br#"{"action":"wire_probe"}"#,
    })
    .unwrap();
    assert_eq!(request.path, "/api/codevalanche-desktop/connectors");
    assert_eq!(request.body, json!({"action":"wire_probe"}));
}
#[test]
fn wire_node_finite_numeric_rounding_and_deep_json_have_no_new_depth_128_limit() {
    for case in corpus()["jsonEdges"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|case| case["representable"] == true && case["finite"] != false)
    {
        let request = decode(&WireRequest {
            method: "POST",
            path: "/api/codevalanche-desktop/local-ai",
            raw_query: "",
            headers: &[],
            body: case["text"].as_str().unwrap().as_bytes(),
        })
        .unwrap();
        if case["kind"] == "number" {
            assert_eq!(
                request.body.as_f64().unwrap().to_bits(),
                case["canonical"]
                    .as_str()
                    .unwrap()
                    .parse::<f64>()
                    .unwrap()
                    .to_bits(),
                "number {}",
                case["name"]
            );
        } else {
            assert_eq!(
                request.body.to_string(),
                case["canonical"].as_str().unwrap()
            );
        }
    }
}

#[test]
fn wire_node_nonfinite_json_remains_numeric_through_original_object_helpers() {
    // This checks the actual feature behavior rather than assuming the parser
    // retained an overflow token or turning a nullable field into a clear action.
    let value: Value = serde_json::from_str("1e400")
        .expect("arbitrary_precision must preserve valid overflow JSON");
    assert!(value.is_number());
    assert!(value.as_f64().is_none());
    for case in corpus()["numberCases"].as_array().unwrap() {
        let path = format!(
            "/api/codevalanche-desktop/{}",
            case["route"].as_str().unwrap()
        );
        let request = decode(&WireRequest {
            method: case["method"].as_str().unwrap(),
            path: &path,
            raw_query: "",
            headers: &[],
            body: case["text"].as_str().unwrap().as_bytes(),
        })
        .unwrap();
        assert!(
            request.body.is_object(),
            "valid overflow JSON failed the static object helper: {path}"
        );
        for descriptor in case["descriptors"].as_array().unwrap() {
            let mut actual = &request.body;
            for segment in descriptor["path"].as_array().unwrap() {
                actual = if let Some(key) = segment.as_str() {
                    &actual[key]
                } else {
                    &actual[segment.as_u64().unwrap() as usize]
                };
            }
            assert_eq!(descriptor["type"], "number");
            assert!(
                actual.is_number(),
                "overflow was coerced to null/string: {path} {}",
                descriptor["path"]
            );
            if descriptor["finite"] == true {
                assert_eq!(actual.as_f64(), descriptor["value"].as_f64());
            } else {
                assert!(
                    actual.as_f64().is_none(),
                    "nonfinite token became finite: {path}"
                );
            }
        }
    }
}

#[test]
fn wire_json_private_number_key_is_an_ordinary_object_like_node() {
    let data = corpus();
    let case = &data["privateNumberKey"];
    assert_eq!(case["helperKind"], "decoded");
    assert_eq!(case["rootType"], "object");
    assert_eq!(case["valueType"], "string");
    let request = decode(&WireRequest {
        method: "POST",
        path: "/api/codevalanche-desktop/claude/accounts",
        raw_query: "",
        headers: &[],
        body: case["text"].as_str().unwrap().as_bytes(),
    })
    .unwrap();
    assert!(request.body.is_object());
    assert_eq!(request.body["$serde_json::private::Number"], case["value"]);
}

#[cfg(feature = "local-ai")]
#[test]
fn wire_nonfinite_nullable_settings_are_rejected_and_null_retains_original_clear_semantics() {
    use std::{collections::BTreeMap, path::Path, sync::Arc};
    struct NoEffects;
    impl crate::HttpTransport for NoEffects {
        fn execute(
            &self,
            _: crate::HttpRequest,
        ) -> Result<crate::HttpResponse, crate::TransportError> {
            panic!("numeric validator must not call a provider")
        }
    }
    impl crate::SecretCustody for NoEffects {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            panic!("no credentials in numeric settings fixture")
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            panic!("no credentials in numeric settings fixture")
        }
    }
    let tmp = app_folder(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test-results/fn2/tmp"),
    );
    for case in corpus()["numericValidatorCases"].as_array().unwrap() {
        let profile = tempfile::tempdir_in(&tmp).unwrap();
        let ctx = crate::Context::new(
            profile.path().to_path_buf(),
            BTreeMap::new(),
            1_800_000_000_000,
            Arc::new(NoEffects),
            Arc::new(NoEffects),
        )
        .unwrap();
        let binding = json!({"modelId":"synthetic","artifactSha256":"a".repeat(64)});
        let text=format!("{{\"action\":\"set_runtime_settings\",\"runtimeSettings\":{{\"modelRuntime\":{{\"binding\":{},\"settings\":{}}}}}}}",binding,case["text"].as_str().unwrap());
        let request = decode(&WireRequest {
            method: "POST",
            path: "/api/codevalanche-desktop/local-ai",
            raw_query: "",
            headers: &[],
            body: text.as_bytes(),
        })
        .unwrap();
        let result =
            crate::local_ai::settings::write(&ctx, &request.body["runtimeSettings"], &[binding]);
        if case["valid"] == true {
            assert!(result.is_ok(), "null control failed: {}", case["text"]);
            assert!(profile
                .path()
                .join("codevalanche-local-ai-runtime-settings.json")
                .is_file());
        } else {
            let error = result.unwrap_err();
            assert_eq!(error.message, case["message"].as_str().unwrap());
            assert!(
                std::fs::read_dir(profile.path()).unwrap().next().is_none(),
                "rejected overflow must not write or clear saved settings"
            );
        }
    }
}

fn assert_node_json_shape(value: &Value, shape: &Value) {
    match shape["kind"].as_str().unwrap() {
        "null" => assert!(value.is_null()),
        "boolean" => assert_eq!(value, &shape["value"]),
        "string" => assert_eq!(value, &shape["value"]),
        "number" => {
            assert!(value.is_number());
            if shape["finite"] == true {
                assert_eq!(
                    value.as_f64(),
                    Some(shape["canonical"].as_str().unwrap().parse::<f64>().unwrap())
                );
            } else {
                assert!(value.as_f64().is_none());
            }
        }
        "array" => {
            let values = value.as_array().unwrap();
            let expected = shape["items"].as_array().unwrap();
            assert_eq!(values.len(), expected.len());
            for (v, s) in values.iter().zip(expected) {
                assert_node_json_shape(v, s);
            }
        }
        "object" => {
            let values = value.as_object().unwrap();
            let expected = shape["entries"].as_array().unwrap();
            assert_eq!(values.len(), expected.len());
            for entry in expected {
                assert_node_json_shape(
                    values.get(entry["key"].as_str().unwrap()).unwrap(),
                    &entry["value"],
                );
            }
        }
        kind => panic!("unexpected Node JSON type {kind}"),
    }
}
#[test]
fn wire_grammar_matches_original_node_json_parse_for_adversarial_and_generated_values() {
    for case in corpus()["grammarCases"].as_array().unwrap() {
        let parsed = parse_node_json(case["text"].as_str().unwrap());
        if case["valid"] == true {
            assert_node_json_shape(
                &parsed.unwrap_or_else(|_| panic!("valid Node JSON rejected: {}", case["text"])),
                &case["shape"],
            );
        } else {
            assert!(
                parsed.is_err(),
                "invalid Node JSON accepted: {}",
                case["text"]
            );
        }
    }
}
#[test]
fn wire_container_grammar_has_no_recursive_parser_stack_or_new_depth_cap() {
    let data = corpus();
    let depth = data["deepGrammar"]["depth"].as_u64().unwrap() as usize;
    assert_eq!(data["deepGrammar"]["valid"], true);
    let text = "[".repeat(depth) + "0" + &"]".repeat(depth);
    let mut value = parse_node_json(&text).unwrap();
    // Consume iteratively too: this is the parser contract, not a recursive
    // serializer/drop stress test of the separate shared Value representation.
    for _ in 0..depth {
        value = match value {
            Value::Array(mut values) => {
                assert_eq!(values.len(), 1);
                values.pop().unwrap()
            }
            _ => panic!("lost a JSON array level"),
        };
    }
    assert_eq!(value, 0);
}

#[test]
fn wire_deep_invalid_json_worker() {
    if std::env::var("FN2_WIRE_INVALID_WORKER").as_deref() != Ok("yes") {
        return;
    }
    let data = corpus();
    let depth = data["deepGrammar"]["depth"].as_u64().unwrap() as usize;
    assert_eq!(data["deepGrammar"]["invalidRejected"], true);
    let text = "[".repeat(depth) + "0" + &"]".repeat(depth) + "x";
    assert!(parse_node_json(&text).is_err());
}
#[test]
fn wire_malformed_deep_json_is_refused_without_recursive_cleanup_crash() {
    use std::{process::Command, sync::atomic::AtomicBool, time::Duration};
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "wire::tests::wire_deep_invalid_json_worker",
            "--nocapture",
        ])
        .env("FN2_WIRE_INVALID_WORKER", "yes");
    let result = codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut command,
        &[],
        Duration::from_secs(10),
        16384,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(
        result.success,
        "invalid Node JSON crashed native cleanup: {}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn wire_deep_valid_request_worker() {
    if std::env::var("FN2_WIRE_VALID_WORKER").as_deref() != Ok("yes") {
        return;
    }
    let depth = corpus()["deepGrammar"]["depth"].as_u64().unwrap() as usize;
    let text = "[".repeat(depth) + "0" + &"]".repeat(depth);
    let object_refusal = std::env::var("FN2_WIRE_VALID_MODE").as_deref() == Ok("object_refusal");
    let request = decode(&WireRequest {
        method: "POST",
        path: if object_refusal {
            "/api/codevalanche-desktop/claude/accounts"
        } else {
            "/api/codevalanche-desktop/local-ai"
        },
        raw_query: "",
        headers: &[],
        body: text.as_bytes(),
    });
    if object_refusal {
        assert!(
            matches!(request,Err(DecodeError::Response(response)) if Some(u64::from(response.status))==corpus()["deepGrammar"]["objectRefusalStatus"].as_u64())
        );
        return;
    }
    let request = request.unwrap();
    let cloned = request.clone();
    assert!(cloned.body.is_array());
    // The shared dispatch owns these ordinary Request operations after decode.
    drop(cloned);
    drop(request);
}

#[test]
fn wire_valid_deep_array_object_helper_refusal_does_not_crash_cleanup() {
    use std::{process::Command, sync::atomic::AtomicBool, time::Duration};
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "wire::tests::wire_deep_valid_request_worker",
            "--nocapture",
        ])
        .env("FN2_WIRE_VALID_WORKER", "yes")
        .env("FN2_WIRE_VALID_MODE", "object_refusal");
    let result = codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut command,
        &[],
        Duration::from_secs(10),
        16384,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(
        result.success,
        "object-helper refusal crashed native cleanup: {}",
        String::from_utf8_lossy(&result.stderr)
    );
}
#[test]
fn wire_valid_deep_request_survives_shared_dispatch_clone_and_drop() {
    use std::{process::Command, sync::atomic::AtomicBool, time::Duration};
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "wire::tests::wire_deep_valid_request_worker",
            "--nocapture",
        ])
        .env("FN2_WIRE_VALID_WORKER", "yes");
    let result = codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut command,
        &[],
        Duration::from_secs(10),
        16384,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(
        result.success,
        "valid Node JSON crashed shared Request clone/drop: {}",
        String::from_utf8_lossy(&result.stderr)
    );
}
