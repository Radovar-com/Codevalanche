//! L5h: replays scripts/fn3/codex-temp-home-oracle.mts. The Codex home of a
//! managed local run made WITHOUT a conversation's continuity: a private
//! throwaway directory under the given root (or the system temp directory),
//! written exactly like a conversation's home but with no cache affinity and
//! no scope, and removed by the run. Synthetic tokens and scratch folders only.
use codevalanche_agent_runtime::provider_routes::{
    codex_home,
    codex_managed::{self, RoundAuthority},
    engine::Binding,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-temp-home-node.json")).unwrap()
}
fn binding(value: &Value) -> Option<Binding> {
    value.is_object().then(|| Binding {
        engine_generation: value["engineGeneration"].as_u64().unwrap(),
        model_generation: value["modelGeneration"].as_u64().unwrap(),
        plan_version: value["planVersion"].as_str().unwrap().into(),
        context_window_tokens: value["contextWindowTokens"].as_u64().unwrap(),
    })
}
fn round(value: &Value) -> Option<RoundAuthority> {
    value.is_object().then(|| RoundAuthority {
        acquisition_id: value["acquisitionId"].as_str().unwrap().into(),
        lease_token: value["leaseToken"].as_str().unwrap().into(),
        round_id: value["roundId"].as_str().unwrap().into(),
        model_tag: value["modelTag"].as_str().unwrap().into(),
        binding: binding(&value["binding"]).unwrap(),
    })
}
fn tree(dir: &Path, root: &str) -> BTreeMap<String, Value> {
    let mut files = BTreeMap::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        if !entry.file_type().unwrap().is_file() {
            continue;
        }
        let text = std::fs::read_to_string(entry.path()).unwrap();
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_catalog = name.starts_with("local-model-catalog");
        let leaf = dir.file_name().unwrap().to_string_lossy().into_owned();
        let shown = scrub(&text, root, &leaf);
        let named = regex::Regex::new(r"-[0-9a-f]{64}\.json$").unwrap().replace(&name, "-<sha>.json").into_owned();
        files.insert(
            named,
            if is_catalog {
                json!({"sha256": Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>(), "bytes": text.len()})
            } else {
                json!(shown)
            },
        );
    }
    files
}
fn scrub(text: &str, root: &str, leaf: &str) -> String {
    let home = Path::new(root).join(leaf).to_string_lossy().into_owned();
    let home_prefix = format!("{home}{}", std::path::MAIN_SEPARATOR);
    let escaped_home_prefix = serde_json::to_string(&home_prefix).unwrap();
    let escaped_home = serde_json::to_string(&home).unwrap();
    let escaped_root = serde_json::to_string(root).unwrap();
    text.replace(&escaped_home_prefix[1..escaped_home_prefix.len() - 1], "<root>/codevalanche-codex-local-<id>/")
        .replace(&home_prefix, "<root>/codevalanche-codex-local-<id>/")
        .replace(&escaped_home[1..escaped_home.len() - 1], "<root>/codevalanche-codex-local-<id>")
        .replace(&home, "<root>/codevalanche-codex-local-<id>")
        .replace(&escaped_root[1..escaped_root.len() - 1], "<root>")
        .replace(root, "<root>")
}

#[test]
fn fixture_scrubbing_preserves_config_bytes_except_the_exact_native_home() {
    let root = std::env::temp_dir().join("codex-home-fixture");
    let root_text = root.to_string_lossy();
    let leaf = "codevalanche-codex-local-Ab1234";
    let path = root.join(leaf).join("local-model-catalog.json");
    let encoded = serde_json::to_string(&path.to_string_lossy()).unwrap();
    let source = format!("model_catalog_json = {encoded}\nunrelated = \"keep\\\\literal\"\n");
    assert_eq!(
        scrub(&source, &root_text, leaf),
        "model_catalog_json = \"<root>/codevalanche-codex-local-<id>/local-model-catalog.json\"\nunrelated = \"keep\\\\literal\"\n"
    );
    assert_eq!(scrub("unrelated\\bytes", &root_text, leaf), "unrelated\\bytes");
}

#[test]
fn a_home_without_continuity_is_a_private_throwaway_directory() {
    let fx = fixture();
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("tmp-root");
    std::fs::create_dir_all(&root).unwrap();
    let root_text = root.to_string_lossy().into_owned();
    for case in fx["made"].as_array().unwrap() {
        let name = &case["name"];
        let input = &case["input"];
        let b = binding(&input["instanceBinding"]);
        let authority = input.get("roundRequestAuthority").and_then(round);
        let made = codex_managed::create_managed_home(&codex_managed::ManagedInput {
            sees_images: false,
            base: input["baseUrl"].as_str().unwrap(),
            token: input["token"].as_str().unwrap(),
            model_tag: input["modelTag"].as_str().unwrap(),
            window: input["modelContextWindow"].as_u64(),
            instance_binding: b.as_ref(),
            managed_run_id: input["managedRunId"].as_str(),
            round: authority.as_ref(),
            terminal: None,
            continuity: None,
            temp_root: Some(&root),
            cache_authority: None,
            idle_timeout_ms: codex_home::stream_idle_timeout_ms(&|_| None),
        })
        .unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message));
        let leaf = made.home.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(made.home.parent().unwrap(), root.as_path(), "{name}");
        assert!(regex::Regex::new(r"^codevalanche-codex-local-[A-Za-z0-9]{6}$").unwrap().is_match(&leaf), "{name}");
        #[cfg(unix)]
        assert_eq!(format!("{:o}", std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&made.home).unwrap().permissions()) & 0o777), case["mode"].as_str().unwrap(), "{name}");
        assert_eq!(json!(made.env), case["env"], "{name}");
        assert_eq!(made.thread_config.clone().unwrap_or(Value::Null), case["nativeThreadConfig"], "{name}");
        assert_eq!(json!(tree(&made.home, &root_text)), case["files"], "{name}");
        assert_eq!(made.credential_scope, "", "{name}");
        assert_eq!(case["parent"], "<root>");
        assert_eq!(case["existsAfterDispose"], false);
        made.dispose();
        assert!(!made.home.exists(), "{name}: the throwaway home is removed");
    }
}

#[test]
fn a_relative_root_falls_back_to_the_system_temp_directory_and_a_missing_one_cannot_hold_a_home() {
    let fx = fixture();
    let base = "http://127.0.0.1:11540";
    let input = |root: &Path| codex_managed::ManagedInput {
        sees_images: false,
        base,
        token: "synthetic-engine-token-0005",
        model_tag: "deepseek-r1:14b",
        window: None,
        instance_binding: None,
        managed_run_id: None,
        round: None,
        terminal: None,
        continuity: None,
        temp_root: Some(Box::leak(root.to_path_buf().into_boxed_path())),
        cache_authority: None,
        idle_timeout_ms: 60_000,
    };
    assert_eq!(fx["fallbackParentIsTmp"], true);
    let fallback = codex_managed::create_managed_home(&input(Path::new("relative"))).unwrap();
    assert_eq!(fallback.home.parent().unwrap(), std::env::temp_dir());
    fallback.dispose();
    let missing = tempfile::tempdir().unwrap().path().join("missing");
    let error = codex_managed::create_managed_home(&input(&missing)).err().expect("a missing root cannot hold a home");
    assert_eq!(error.code, "write_failed");
    assert_eq!(fx["errors"][0]["code"], "write_failed");
    assert!(error.message.starts_with("Codevalanche could not create the isolated Codex home for this local run: "));
}

#[test]
fn local_vision_is_only_advertised_on_the_served_model_with_an_adapter() {
    let catalog = |enabled| codex_managed::model_catalog("local-fixture", Some(65536), true, enabled)
        .unwrap_or_else(|e| panic!("{}", e.message));
    let mut plain = catalog(false);
    let visual = catalog(true);
    assert_eq!(plain["models"][0]["input_modalities"], serde_json::json!(["text"]));
    plain["models"][0]["input_modalities"] = serde_json::json!(["text", "image"]);
    assert_eq!(visual, plain);
}
