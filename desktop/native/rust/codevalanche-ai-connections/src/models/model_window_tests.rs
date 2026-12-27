use super::super::codex_lists_agree_test::Offline;
use super::*;
use serde_json::json;
use std::{collections::BTreeMap, sync::Arc};

fn window(declared: &DeclaredWindows, id: &str, harness: &str) -> (Option<u64>, WindowOrigin) {
    resolve(declared, id, harness, None, None)
}

/// What the model list shows is what the move of a conversation budgets with,
/// for every model this build ships and the ones Codex names itself.
#[test]
fn the_model_list_shows_the_window_the_handoff_uses() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(dir.path().to_path_buf(), BTreeMap::new(), 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
    let declared = DeclaredWindows::current(&ctx);
    let shown = |id: &str, harness: &str| super::super::details::window(&ctx, id, Some(harness), &declared).map(|w| w["maxTokens"].clone());
    let list = shipped();
    let mut compared = 0;
    for row in list["models"].as_array().unwrap() {
        let id = row["id"].as_str().unwrap();
        let Some((driver, _)) = qualified(id).filter(|(driver, _)| !is_local_driver(driver)) else { continue };
        for harness in crate::harness::selectable_for_driver(&driver, None) {
            assert_eq!(shown(id, harness), window(&declared, id, harness).0.map(|n| json!(n)), "{id} in {harness}");
            compared += 1;
        }
    }
    assert!(compared > 30, "{compared}");
    // Models newer than the shipped list, known to the bundled Codex.
    assert_eq!(shown("codex:gpt-6.2-sol", "codex"), Some(json!(475_000)));
    assert_eq!(shown("openai:gpt-6.1-sol", "codex"), Some(json!(475_000)));
    assert_eq!(shown("openai:gpt-5.4", "codex"), Some(json!(258_400)));
}

/// A signed list from the network reaches both readers.
#[test]
fn a_signed_list_from_the_network_changes_the_window() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let dir = tempfile::tempdir().unwrap();
    let key = Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap().as_ref()).unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_CURRENT_VERSION".to_owned(), "1.0.0".to_owned()),
        ("FN2_MODEL_CATALOG_PUBLIC_KEY".to_owned(), STANDARD.encode(key.public_key().as_ref())),
    ]);
    let ctx = Context::new(dir.path().to_path_buf(), env, 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
    assert_eq!(window(&DeclaredWindows::current(&ctx), "claude:claude-opus-9", "claude-code").0, Some(1_000_000), "its family's newest");
    let bytes = serde_json::to_vec(&json!({"schema":"codevalanche.model-catalog@1","revision":2,"generatedAt":"2026-12-26T00:00:00Z","models":[
        {"id":"claude:claude-opus-9","provider":"anthropic-cli","label":"Opus 9","contextWindowTokens":2_000_000},
        {"id":"claude:claude-opus-10","provider":"anthropic-cli","label":"Opus 10","contextWindowTokens":3_000_000,"minAppVersion":"99.0.0"},
    ]})).unwrap();
    let folder = dir.path().join("model-catalog");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("accepted.sig"), STANDARD.encode(key.sign(&[b"codevalanche.model-catalog@1\n".as_slice(), &bytes].concat()).as_ref())).unwrap();
    std::fs::write(folder.join("accepted.json"), bytes).unwrap();
    let declared = DeclaredWindows::current(&ctx);
    assert_eq!(window(&declared, "claude:claude-opus-9", "claude-code"), (Some(2_000_000), WindowOrigin::Catalog));
    assert_eq!(super::super::details::window(&ctx, "claude:claude-opus-9", Some("claude-code"), &declared).unwrap()["maxTokens"], 2_000_000);
}

#[test]
fn a_models_own_row_comes_first_then_the_other_anthropic_route_then_its_family() {
    let declared = |rows: &[(&str, u64)]| DeclaredWindows::of(&json!({"models": rows.iter().map(|(id, n)| json!({"id":id,"declaredWindowTokens":n})).collect::<Vec<_>>()}));
    let rows = declared(&[("claude:claude-opus-5", 300_000), ("claude:claude-opus-5-5", 1_000_000), ("anthropic:claude-opus-5-5", 500_000), ("claude:claude-haiku-4-5-20251001", 250_000)]);
    let tokens = |id: &str| window(&rows, id, "claude-code");
    assert_eq!(tokens("anthropic-cli:claude-opus-5-5"), (Some(1_000_000), WindowOrigin::Catalog));
    assert_eq!(tokens("anthropic:claude-opus-5-5"), (Some(500_000), WindowOrigin::Catalog));
    assert_eq!(tokens("anthropic:claude-opus-5"), (Some(300_000), WindowOrigin::Catalog));
    assert_eq!(tokens("claude:claude-opus-9"), (Some(1_000_000), WindowOrigin::Catalog));
    assert_eq!(tokens("claude:claude-haiku-9-1"), (Some(250_000), WindowOrigin::Catalog));
    assert_eq!(tokens("claude:claude-newfamily-1"), (Some(200_000), WindowOrigin::HarnessDefault));
    // The harness's own reports and numbers beat every list.
    assert_eq!(resolve(&rows, "claude:claude-opus-5", "claude-code", None, Some(7)), (Some(7), WindowOrigin::Learned));
    assert_eq!(resolve(&rows, "claude:claude-opus-5", "claude-code", Some(5), Some(7)), (Some(5), WindowOrigin::Native));
    assert_eq!(tokens("claude:claude-opus-5[1m]"), (Some(1_000_000), WindowOrigin::Native));
    let codex = declared(&[("codex:gpt-6.1-sol", 9), ("codex:gpt-99", 900_000)]);
    assert_eq!(window(&codex, "codex:gpt-6.1-sol", "codex"), (Some(475_000), WindowOrigin::Native));
    assert_eq!(window(&codex, "codex:gpt-99", "codex"), (Some(900_000), WindowOrigin::Catalog));
    assert_eq!(window(&codex, "lmstudio:qwen", "codex"), (None, WindowOrigin::Estimate));
}

#[test]
fn learned_store_refuses_what_it_cannot_vouch_for() {
    let dir = tempfile::tempdir().unwrap();
    let store = dir.path().join(LEARNED_STORE);
    let entry = |model: &str, harness: &str| json!({"harnessId":harness,"modelId":model,"windowTokens":123,"maxOutputTokens":null,"observedAt":"2026-10-01T00:00:00Z"});
    std::fs::write(&store, json!({"format":"codevalanche.desktop.learned_model_windows.v1","entries":[
        entry("claude:claude-x", "claude-code"), entry("deepseek:x", "claude-code"), entry("anthropic-cli:y", "codex"),
    ]}).to_string()).unwrap();
    // A non-canonical spelling, a gateway driver or another harness's driver is never stored.
    assert_eq!(learned(&store, "claude-code", "claude:claude-x"), None);
    assert_eq!(learned(&store, "claude-code", "deepseek:x"), None);
    assert_eq!(learned(&store, "codex", "anthropic-cli:y"), None);
    std::fs::write(&store, json!({"format":"other","entries":[entry("anthropic-cli:z", "claude-code")]}).to_string()).unwrap();
    assert_eq!(learned(&store, "claude-code", "anthropic-cli:z"), None);
    std::fs::write(&store, json!({"format":"codevalanche.desktop.learned_model_windows.v1","entries":[entry("anthropic-cli:z", "claude-code")]}).to_string()).unwrap();
    assert_eq!(learned(&store, "claude-code", "claude:z"), Some(123));
    assert_eq!(learned(&dir.path().join("missing.json"), "claude-code", "claude:z"), None);
}
