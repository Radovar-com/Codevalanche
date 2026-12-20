//! Native registry consistency, target eligibility and permission routing.
use codevalanche_harness_registry::{self as harness, runtime};
use host_json::{json, Value};

fn opt(value: Option<&str>) -> Value {
    value.map_or(Value::Null, |v| json!(v))
}

#[test]
fn registry_data_is_nodes() {
    let data: Value = host_json::from_str(include_str!("../src/registry.json")).unwrap();
    let raw: Vec<Value> = harness::descriptors().iter().map(|d| d.raw.clone()).collect();
    assert_eq!(json!(raw), data["harnesses"]);
    assert_eq!(json!(harness::ids()), data["harnessIds"]);
    assert_eq!(json!(harness::provider_driver_ids()), data["providerDriverIds"]);
    assert_eq!(harness::api_key_gateway_max_retries(), 5);
    for d in harness::descriptors() {
        assert_eq!(d.id, d.raw["id"]);
        assert_eq!(opt(d.cli_id.as_deref()), d.raw["version"]["cliId"]);
    }
}

#[test]
fn every_driver_has_one_catalog_row_and_one_default_row() {
    let ids: Vec<&str> = harness::provider_driver_ids().iter().map(String::as_str).collect();
    let catalog: Vec<&str> = harness::provider_drivers().iter().map(|p| p.id.as_str()).collect();
    assert_eq!(catalog, ids, "catalog rows follow driver-registry order");
    let mut defaults: Vec<&str> = harness::default_provider_rows().iter().map(|r| r.provider_id.as_str()).collect();
    defaults.sort_unstable();
    let mut sorted = ids.clone();
    sorted.sort_unstable();
    assert_eq!(defaults, sorted, "one default row per driver");
    for p in harness::provider_drivers() {
        assert!(!p.label.is_empty(), "{}", p.id);
        assert!(["remote_api", "remote_subscription", "local_http", "local_process", "external_agent"].contains(&p.kind.as_str()), "{}", p.id);
        // Only remote APIs need a key; subscriptions, local runtimes and external agents never do.
        assert_eq!(p.secret_required, p.kind == "remote_api", "{}", p.id);
    }
    for id in ["acp", "opencode", "pi", "muse"] {
        assert!(harness::provider_driver(id).unwrap().is_external_agent(), "{id}");
    }
    assert!(harness::provider_driver("unknown").is_none());
}

#[test]
fn permission_route_harness_takes_an_explicit_native_harness_only_without_a_model() {
    assert_eq!(harness::permission_route_harness("", "gemini-cli"), Some("gemini-cli"));
    assert_eq!(harness::permission_route_harness("", "opencode"), None);
    assert_eq!(harness::permission_route_harness("openai:gpt", "claude-code"), None);
    assert_eq!(harness::permission_route_harness("openai:gpt", "codex"), Some("codex"));
}

fn inventory(state: &str, compat: &str, enabled: bool) -> Value {
    json!({"providers":[
        {"providerId":"openai","settings":{"effectiveEnabled":enabled},"cli":{"cliId":"codex","executablePath":"/x/codex","detectedVersion":"1.2.3","state":state,"compatibility":{"kind":compat}}},
        {"providerId":"anthropic-cli","settings":{"effectiveEnabled":true},"cli":null}
    ]})
}

#[test]
fn harness_cli_applies_the_target_checks() {
    let ok = runtime::harness_cli(&inventory("ready", "exact", true), "codex", Some("openai")).unwrap();
    assert_eq!((ok.cli_id.as_str(), ok.executable_path.as_str(), ok.detected_version.as_str()), ("codex", "/x/codex", "1.2.3"));
    assert!(runtime::harness_cli(&inventory("auth_required", "exact", true), "codex", None).is_ok());
    let unqualified = Err("projects_native_runtime_unqualified");
    assert_eq!(runtime::harness_cli(&inventory("absent", "exact", true), "codex", None).map(|_| ()), unqualified);
    assert_eq!(runtime::harness_cli(&inventory("ready", "unsupported", true), "codex", None).map(|_| ()), unqualified);
    assert_eq!(runtime::harness_cli(&inventory("ready", "version_unreadable", true), "codex", None).map(|_| ()), unqualified);
    assert_eq!(runtime::harness_cli(&inventory("ready", "exact", false), "codex", Some("openai")).map(|_| ()), unqualified);
    assert!(runtime::harness_cli(&inventory("ready", "exact", false), "codex", None).is_ok());
    assert_eq!(runtime::harness_cli(&inventory("ready", "exact", true), "claude-code", None).map(|_| ()), unqualified);
    let route = Err("projects_target_route_unsupported");
    assert_eq!(runtime::harness_cli(&inventory("ready", "exact", true), "grok", None).map(|_| ()), route);
    assert_eq!(runtime::harness_cli(&inventory("ready", "exact", true), "acp", None).map(|_| ()), route);
    assert_eq!(runtime::harness_cli(&inventory("ready", "exact", true), "nope", None).map(|_| ()), route);
}

#[test]
fn js_number_prints_as_ecmascript() {
    for (value, text) in [(0.0, "0"), (3.0, "3"), (1767323045123.4568, "1767323045123.4568"), (1793704794863.3862, "1793704794863.3862"), (0.5, "0.5"), (65024.0, "65024")] {
        assert_eq!(runtime::js_number(value), text);
    }
}
