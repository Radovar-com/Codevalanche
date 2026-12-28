//! L5a: the gateway and local-server routes against Node's real code
//! (the retired provider-routes oracle ->
//! `tests/fixtures/fn3-agent-runtime/provider-routes-node.json`): the table,
//! the Claude and Codex homes (path, bytes, grant), the child environments and
//! the continuity fingerprints.
use codevalanche_agent_runtime::provider_routes::{claude_home, codex_home, env, gateways};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

fn fixture() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/provider-routes-node.json");
    serde_json::from_slice(&std::fs::read(path).expect("fixture")).expect("json")
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn map(value: &Value) -> env::Env {
    value.as_object().map(|object| object.iter().map(|(k, v)| (k.clone(), text(v).to_owned())).collect()).unwrap_or_default()
}
fn tree(dir: &Path) -> BTreeMap<String, String> {
    let mut files = BTreeMap::new();
    fn walk(base: &Path, current: &Path, files: &mut BTreeMap<String, String>) {
        for entry in std::fs::read_dir(current).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(base, &path, files);
            } else {
                files.insert(path.strip_prefix(base).unwrap().to_string_lossy().into_owned(), std::fs::read_to_string(&path).unwrap());
            }
        }
    }
    walk(dir, dir, &mut files);
    files
}
fn expected_files(value: &Value) -> BTreeMap<String, String> {
    value.as_object().unwrap().iter().map(|(k, v)| (k.clone(), text(v).to_owned())).collect()
}

#[test]
fn the_gateway_table_is_the_incumbents() {
    let fixture = fixture();
    let rows = fixture["gateways"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), gateways::GATEWAYS.len());
    for (row, gateway) in rows.iter().zip(gateways::GATEWAYS.iter()) {
        assert_eq!(text(&row["driverId"]), gateway.driver_id);
        assert_eq!(text(&row["harnessId"]), gateway.harness_id);
        assert_eq!(text(&row["baseUrl"]), gateway.base_url);
        assert_eq!(text(&row["credentialEnvKey"]), gateway.credential_env_key);
        assert_eq!(text(&row["vendorLabel"]), gateway.vendor_label);
        let responses = text(&row["dialect"]) == "openai_responses";
        assert_eq!(responses, gateway.dialect == gateways::Dialect::OpenAiResponses, "{}", gateway.driver_id);
        let renames = row["wireModelIds"].as_object().unwrap();
        assert_eq!(renames.len(), gateway.wire_model_ids.len());
        for (from, to) in gateway.wire_model_ids {
            assert_eq!(renames[*from], *to);
        }
    }
    assert_eq!(fixture["gateways"]["maxRetries"], gateways::MAX_RETRIES);
    for case in fixture["gateways"]["wireCases"].as_array().unwrap() {
        let gateway = gateways::gateway(text(&case["driverId"])).unwrap();
        assert_eq!(gateways::wire_model_id(gateway, text(&case["model"])), text(&case["wire"]), "{case}");
    }
    for case in fixture["gateways"]["lookup"].as_array().unwrap() {
        assert_eq!(gateways::gateway(text(&case["driverId"])).is_some(), case["found"] == true, "{case}");
    }
    for (harness, drivers) in fixture["gateways"]["byHarness"].as_object().unwrap() {
        let ours = gateways::GATEWAYS.iter().filter(|g| g.harness_id == harness).map(|g| g.driver_id).collect::<Vec<_>>();
        assert_eq!(ours, drivers.as_array().unwrap().iter().map(text).collect::<Vec<_>>());
    }
    for case in fixture["claude"]["pins"].as_array().unwrap() {
        let ours = gateways::model_class_pins(text(&case["input"])).into_iter().map(|(k, v)| (k.to_owned(), v)).collect::<env::Env>();
        assert_eq!(ours, map(&case["output"]), "{case}");
    }
}
