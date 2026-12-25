use super::*;
use std::{
    collections::BTreeMap,
    path::Path,
    process::Command,
    sync::{atomic::AtomicBool, Arc},
    time::Duration,
};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
const DEPTH: usize = 50_000;
fn nested(depth: usize) -> String {
    "[".repeat(depth) + "0" + &"]".repeat(depth)
}
fn child(mode: &str) {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "json_compat::depth_tests::fn2_json_depth_worker",
            "--nocapture",
        ])
        .env("FN2_JSON_DEPTH_MODE", mode);
    let output = codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut command,
        &[],
        Duration::from_secs(20),
        16384,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(
        output.success,
        "JSON depth mode {mode} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
fn root() -> tempfile::TempDir {
    let tmp = app_folder(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test-results/fn2/tmp"),
    );
    tempfile::tempdir_in(tmp).unwrap()
}
struct NoEffects;
struct RoundTripCustody;
impl crate::SecretCustody for RoundTripCustody {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, text: &str) -> Result<Vec<u8>, String> {
        Ok(text.as_bytes().to_vec())
    }
    fn decrypt(&self, bytes: &[u8]) -> Result<String, String> {
        String::from_utf8(bytes.to_vec()).map_err(|_| "synthetic ciphertext".into())
    }
}
#[cfg(feature = "services")]
struct HistoryAuthority(std::path::PathBuf);
#[cfg(feature = "services")]
impl crate::services::NativeServicesAuthority for HistoryAuthority {
    fn workspace_root(&self, _: &str) -> Result<std::path::PathBuf, String> {
        Ok(self.0.clone())
    }
    fn conversation_scope(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Option<crate::services::ServiceScope>, String> {
        Ok(Some(history_scope()))
    }
}
#[cfg(feature = "services")]
fn history_scope() -> crate::services::ServiceScope {
    crate::services::ServiceScope {
        tenant_id: "t".into(),
        user_id: "u".into(),
        workspace_id: "w".into(),
        conversation_id: "c".into(),
    }
}
impl crate::SecretCustody for NoEffects {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("no credentials in deep JSON fixture")
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("no credentials in deep JSON fixture")
    }
}
impl crate::HttpTransport for NoEffects {
    fn execute(&self, _: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
        panic!("deep ignored fields must not dispatch network")
    }
}
#[test]
fn fn2_json_depth_worker() {
    let Ok(mode) = std::env::var("FN2_JSON_DEPTH_MODE") else {
        return;
    };
    match mode.as_str() {
        "duplicate" => {
            let text = format!("{{\"x\":{},\"x\":0}}", nested(DEPTH));
            let value = crate::wire::parse_node_json(&text).unwrap();
            assert_eq!(value, serde_json::json!({"x":0}));
        }
        "compact" => {
            let text = nested(DEPTH);
            let value = crate::wire::parse_node_json(&text).unwrap();
            let bytes = to_vec(&value).unwrap();
            assert_eq!(bytes, text.as_bytes());
            drop_iterative(value);
        }
        "response" => {
            let text = nested(DEPTH);
            let value = crate::wire::parse_node_json(&text).unwrap();
            let response = crate::Response::json(200, value);
            assert_eq!(response.body, text.as_bytes());
        }
        "storage" => {
            let text = nested(2048);
            let value = crate::wire::parse_node_json(&text).unwrap();
            let root = root();
            let path = root.path().join("deep.json");
            crate::storage::write_json_atomic(&path, &value).unwrap();
            drop_iterative(value);
            let bytes = std::fs::read(path).unwrap();
            assert_eq!(bytes.last(), Some(&b'\n'));
            let value = from_slice(&bytes).unwrap();
            let mut current = &value;
            for _ in 0..2048 {
                current = &current[0];
            }
            assert_eq!(current, 0);
            drop_iterative(value);
        }
        #[cfg(feature = "services")]
        "services" | "dispatch" => {
            let root = root();
            let ctx = crate::Context::new(
                root.path().to_path_buf(),
                BTreeMap::new(),
                1_800_000_000_000,
                Arc::new(NoEffects),
                Arc::new(NoEffects),
            )
            .unwrap();
            let text = format!(
                "{{\"action\":\"fn2_unknown_action\",\"ignored\":{}}}",
                nested(DEPTH)
            );
            assert!(text.len() < 1048576);
            let input = crate::wire::WireRequest {
                method: "POST",
                path: "/api/codevalanche-desktop/plugins",
                raw_query: "",
                headers: &[],
                body: text.as_bytes(),
            };
            let response = if mode == "services" {
                let request = crate::wire::decode(&input).unwrap();
                crate::services::Services::new()
                    .handle(&ctx, &request)
                    .unwrap()
            } else {
                #[cfg(feature = "connections")]
                {
                    crate::domain::AiConnections::new(&ctx)
                        .handle_wire(&ctx, &input)
                        .unwrap()
                }
                #[cfg(not(feature = "connections"))]
                {
                    panic!("dispatch mode requires connections feature")
                }
            };
            assert_eq!(response.status, 400);
            assert_eq!(
                from_slice(&response.body).unwrap()["error"],
                "unknown_action"
            );
        }
        #[cfg(feature = "services")]
        "plugin-args" => {
            let root = root();
            let ctx = crate::Context::new(
                root.path().to_path_buf(),
                BTreeMap::new(),
                1_800_000_000_000,
                Arc::new(NoEffects),
                Arc::new(NoEffects),
            )
            .unwrap();
            let text=format!("{{\"action\":\"add_mcp\",\"name\":\"fixture\",\"transport\":{{\"command\":\"native\",\"args\":[{}]}}}}",nested(DEPTH));
            let request = crate::wire::decode(&crate::wire::WireRequest {
                method: "POST",
                path: "/api/codevalanche-desktop/plugins",
                raw_query: "",
                headers: &[],
                body: text.as_bytes(),
            })
            .unwrap();
            let response = crate::services::Services::new()
                .handle(&ctx, &request)
                .unwrap();
            assert_eq!(response.status, 400);
            assert_eq!(
                from_slice(&response.body).unwrap()["error"],
                "name_and_transport_required"
            );
        }
        #[cfg(feature = "services")]
        "history" | "history-export" => {
            let root = root();
            let ctx = crate::Context::new(
                root.path().to_path_buf(),
                BTreeMap::new(),
                1_800_000_000_000,
                Arc::new(NoEffects),
                Arc::new(RoundTripCustody),
            )
            .unwrap();
            let scope = history_scope();
            let service = crate::services::Services::new()
                .with_authority(Arc::new(HistoryAuthority(root.path().to_path_buf())));
            let depth = if mode == "history" { DEPTH } else { 2048 };
            let text=format!("{{\"id\":\"a\",\"service\":\"supabase\",\"operation\":\"read\",\"outcome\":\"success\",\"target\":\"synthetic\",\"at\":\"2027-01-15T08:00:00.000Z\",\"ignored\":{}}}",nested(depth));
            service
                .record_action(&ctx, &scope, crate::wire::parse_node_json(&text).unwrap())
                .unwrap();
            // A settled action is immutable; ignoring a replacement must dispose of
            // both the candidate and the existing deep rows safely too.
            service
                .record_action(&ctx, &scope, crate::wire::parse_node_json(&text).unwrap())
                .unwrap();
            if mode == "history-export" {
                let exported = service.export_history(&ctx, &scope).unwrap();
                let value = from_str(&exported).unwrap();
                assert_eq!(value["actions"][0]["target"], "synthetic");
                drop_iterative(value);
            } else {
                let mut request = crate::Request::new(
                    "GET",
                    "/api/codevalanche-desktop/connected-services",
                    Value::Null,
                );
                request.query.insert("workspaceId".into(), "w".into());
                request.query.insert("conversationId".into(), "c".into());
                let response = service.handle(&ctx, &request).unwrap();
                assert_eq!(response.status, 200);
                let value = from_slice(&response.body).unwrap();
                assert_eq!(value["actions"][0]["id"], "a");
                drop_iterative(value);
            }
        }
        other => panic!("unknown fixture mode {other}"),
    }
}
#[test]
fn fn2_json_duplicate_deep_old_value_is_disposed_iteratively() {
    child("duplicate");
}
#[test]
fn fn2_json_compact_serialization_is_iterative() {
    child("compact");
}
#[test]
fn fn2_json_response_serialization_and_owned_value_drop_are_iterative() {
    child("response");
}
#[test]
fn fn2_json_storage_pretty_serialization_is_iterative() {
    child("storage");
}
#[cfg(feature = "services")]
#[test]
fn fn2_json_services_unknown_plugin_action_ignores_deep_field_without_crash() {
    child("services");
}
#[cfg(feature = "connections")]
#[test]
fn fn2_json_admitted_dispatch_unknown_plugin_action_ignores_deep_field_without_crash() {
    child("dispatch");
}
#[cfg(feature = "services")]
#[test]
fn fn2_json_plugin_rejects_nested_argument_before_copying_it() {
    child("plugin-args");
}
#[cfg(feature = "services")]
#[test]
fn fn2_json_service_history_records_and_ignores_terminal_replacement_iteratively() {
    child("history");
}
#[cfg(feature = "services")]
#[test]
fn fn2_json_service_history_exports_pretty_without_recursive_value_copy() {
    child("history-export");
}
#[test]
fn fn2_json_iterative_serializer_matches_existing_compact_and_pretty_bytes() {
    let mut values = vec![
        serde_json::json!(null),
        serde_json::json!([]),
        serde_json::json!({}),
        serde_json::json!({"empty":[],"object":{},"nested":[true,false,null,{"field":"quote\"slash\\\n\u{0000} café 🦀"}],"float":1.25,"whole_float":2.0,"negative":-17}),
    ];
    values.push(from_str("{\"overflow\":1e400,\"negative\":-1e400,\"$serde_json::private::Number\":\"plain data\"}").unwrap());
    for text in [
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/docs/archive/shipped-settings-defaults.json"
        )),
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/services/catalog.json"
        )),
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/local_ai/staff.generated.json"
        )),
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/models/shipped-catalog.json"
        )),
    ] {
        values.push(from_str(text).unwrap());
    }
    for value in values {
        let expected = for_serialization(clone_iterative(&value));
        assert_eq!(
            to_vec(&value).unwrap(),
            serde_json::to_vec(&expected).unwrap()
        );
        assert_eq!(
            to_vec_pretty(&value).unwrap(),
            serde_json::to_vec_pretty(&expected).unwrap()
        );
        drop_iterative(expected);
        drop_iterative(value);
    }
}
