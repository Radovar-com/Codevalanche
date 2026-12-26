//! Exercise the real projection with isolated provider observations. No CLI or account access.
use super::{fixture, BTreeMap, Context, Instant, ModelsService, Value, PEER_READS};
use crate::accounts::profiles::{connection_id, Provider};
use crate::models::{evidence, projection};
use serde_json::json;
use sha2::{Digest, Sha256};

fn observation(driver: &str, account: &str) -> evidence::Observation {
    evidence::Observation {
        definition: json!({"id":driver,"kind":"remote_subscription"}),
        config: json!({"enabled":true}),
        runtime: json!({"accountRef":account,"connection":{"kind":"runnable"}}),
        status: json!({"status":"ready"}),
        discovered: Vec::new(),
        effective_enabled: true,
        activation: "enabled".into(),
        catalog_evidence: None,
        native_discovery: (driver == "codex").then(|| json!({"state":"live"})),
    }
}

fn profile(ctx: &Context, index: usize, alias: &str) {
    let dir = Provider::Claude.root(ctx).join(format!("acct_{index:08x}"));
    std::fs::create_dir_all(&dir).unwrap();
    let identity = json!({"oauthAccount":{"emailAddress":format!("profile-{index}@example.test")}});
    std::fs::write(
        dir.join(".claude.json"),
        serde_json::to_vec(&identity).unwrap(),
    )
    .unwrap();
    std::fs::write(
        dir.join("codevalanche-profile.json"),
        serde_json::to_vec(&json!({"alias":alias})).unwrap(),
    )
    .unwrap();
}

fn catalog(
    ctx: &Context,
    declared: &Value,
    items: &[evidence::Observation],
    changed: bool,
) -> (Value, usize) {
    let settings = evidence::Settings::load(ctx);
    PEER_READS.set(0);
    let result = projection::models(
        ctx,
        &settings,
        items,
        declared,
        changed,
        None,
        Some(BTreeMap::new()),
    );
    (result, PEER_READS.get())
}

#[test]
fn managed_configuration_reports_degraded_catalog() {
    let (_dir, ctx) = fixture();
    let service = ModelsService::new();
    let mut item = observation("codex", "fixture");
    item.native_discovery = Some(json!({
        "state":"fallback", "reason":"codex_model_discovery_failed:host_config_isolation_failed", "liveModelCount":0
    }));
    let (answer, _) = catalog(&ctx, service.shipped().unwrap(), &[item], false);
    assert_eq!(answer["degraded"], true);
    assert_eq!(answer["providerCatalogs"][0]["providerId"], "codex");
    assert_eq!(answer["providerCatalogs"][0]["state"], "error");
    assert_eq!(answer["providerCatalogs"][0]["error"], "host_config_isolation_failed");
    assert_eq!(answer["models"][0]["source"], "static-snapshot");
}

#[test]
fn one_profile_scan_per_offered_provider_in_the_shipped_catalog() {
    let service = ModelsService::new();
    let declared = service.shipped().unwrap();
    let items = [
        observation("codex", "first@example.test"),
        observation("anthropic-cli", "second@example.test"),
    ];
    let mut scans = Vec::new();
    for count in [0, 2] {
        for _ in 0..5 {
            let (_dir, ctx) = fixture();
            for index in 0..count {
                profile(&ctx, index, "Synthetic");
            }
            let start = Instant::now();
            let (response, reads) = catalog(&ctx, declared, &items, false);
            let elapsed = start.elapsed().as_micros();
            let digest = Sha256::digest(serde_json::to_vec(&response).unwrap());
            let rows = response["models"].as_array().unwrap();
            eprintln!("projection_us profiles={count} rows={} scans={reads} elapsed={elapsed} digest={digest:x}", rows.len());
            for item in &items {
                let driver = item.id();
                let expected = connection_id(driver, item.runtime["accountRef"].as_str().unwrap());
                let offered = rows
                    .iter()
                    .filter(|row| row["provider"] == driver)
                    .collect::<Vec<_>>();
                assert!(offered.len() > 1);
                for model in offered {
                    let peers = model["connections"].as_array().unwrap();
                    assert_eq!(model["modelChoice"]["connectionId"], expected);
                    assert_eq!(peers[0]["connectionId"], expected);
                    assert_eq!(peers[0]["isActive"], true);
                    if driver == "codex" {
                        assert_eq!(peers.len(), 1);
                        assert_eq!(peers[0]["catalogState"], "fresh");
                    } else {
                        assert_eq!(peers.len(), count + 1);
                        for (index, peer) in peers.iter().skip(1).enumerate() {
                            assert_eq!(
                                peer["connectionId"],
                                connection_id(driver, &format!("profile-{index}@example.test"))
                            );
                            assert_eq!(peer["isActive"], false);
                            assert_eq!(peer["alias"], "Synthetic");
                        }
                    }
                }
            }
            scans.push(reads);
        }
    }
    assert_eq!(scans, vec![items.len(); 10]);
}

#[test]
fn profile_rows_are_local_to_the_current_projection_and_only_read_when_offered() {
    let service = ModelsService::new();
    let declared = service.shipped().unwrap();
    let (_dir, ctx) = fixture();
    let (_other_dir, other) = fixture();
    let mut items = [observation("anthropic-cli", "active@example.test")];
    profile(&ctx, 0, "Original");
    let generation = service.provider_catalog_generation(&ctx);
    let (first, _) = catalog(&ctx, declared, &items, false);
    profile(&ctx, 0, "Updated");
    assert_ne!(generation, service.provider_catalog_generation(&ctx));
    let (next, _) = catalog(&ctx, declared, &items, false);
    let (isolated, _) = catalog(&other, declared, &items, false);
    assert_eq!(first["models"][0]["connections"][1]["alias"], "Original");
    assert_eq!(next["models"][0]["connections"][1]["alias"], "Updated");
    assert_eq!(
        isolated["models"][0]["connections"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let (retired, reads) = catalog(&ctx, declared, &items, true);
    assert_eq!(reads, 0);
    assert!(retired["models"].as_array().unwrap().is_empty());
    items[0].effective_enabled = false;
    let (disabled, reads) = catalog(&ctx, declared, &items, false);
    assert_eq!(reads, 0);
    assert!(disabled["catalogModels"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row.get("connections").is_none()));
}
