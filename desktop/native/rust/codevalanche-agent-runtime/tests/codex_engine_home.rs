//! The home and the request scope of a Codex run over the managed engine, by
//! the frozen answers of the earlier implementation. Synthetic tokens only.
use codevalanche_agent_runtime::provider_routes::{
    codex_home,
    codex_managed::{self, CacheAuthority, ManagedInput, RoundAuthority, TerminalContract, TrustedRuntime},
    engine::Binding,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-engine-home-node.json")).unwrap()
}
fn rows<'a>(fixture: &'a Value, name: &str) -> &'a [Value] {
    let rows = fixture[name].as_array().unwrap();
    assert!(!rows.is_empty(), "{name}");
    rows
}
fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}
fn binding(value: &Value) -> Option<Binding> {
    value.is_object().then(|| Binding {
        engine_generation: value["engineGeneration"].as_u64().unwrap(),
        model_generation: value["modelGeneration"].as_u64().unwrap(),
        plan_version: text(&value["planVersion"]),
        context_window_tokens: value["contextWindowTokens"].as_u64().unwrap(),
    })
}
fn round(value: &Value) -> Option<RoundAuthority> {
    value.is_object().then(|| RoundAuthority {
        acquisition_id: text(&value["acquisitionId"]),
        lease_token: text(&value["leaseToken"]),
        round_id: text(&value["roundId"]),
        model_tag: text(&value["modelTag"]),
        binding: binding(&value["binding"]).unwrap(),
    })
}
fn cache_authority(value: &Value) -> Option<CacheAuthority> {
    value.is_object().then(|| CacheAuthority {
        tenant_id: text(&value["tenantId"]),
        user_id: text(&value["userId"]),
        identity_source: text(&value["identitySource"]),
        identity_provider: text(&value["identityProvider"]),
        session_id: text(&value["sessionId"]),
        account_id: text(&value["accountId"]),
        connection_id: text(&value["connectionId"]),
    })
}
fn continuity<'a>(value: &'a Value, root_dir: &'a Path) -> codex_home::Continuity<'a> {
    codex_home::Continuity {
        root_dir,
        workspace_id: value["workspaceId"].as_str().unwrap(),
        conversation_id: value["conversationId"].as_str().unwrap(),
        driver_id: value["driverId"].as_str(),
        connection_id: None,
        credential_scope: None,
    }
}
/// The input's `<root>` is the scratch folder; the answers come back with it scrubbed.
fn make(input: &Value, idle: &Value, root: &Path) -> Result<codex_managed::ManagedHome, codevalanche_agent_runtime::provider_routes::claude_home::HomeError> {
    let from = &input["continuity"];
    let root = if from["rootDir"] == "<root>" { root } else { Path::new(from["rootDir"].as_str().unwrap()) };
    let kept = continuity(from, root);
    let instance = binding(&input["instanceBinding"]);
    let authority = round(&input["roundRequestAuthority"]);
    let terminal = input["managedTerminalContract"].is_object().then(|| TerminalContract {
        codex_version: text(&input["managedTerminalContract"]["codexVersion"]),
        codex_sha256: text(&input["managedTerminalContract"]["codexSha256"]),
    });
    codex_managed::create_managed_home(&ManagedInput {
        sees_images: false,
        base: input["baseUrl"].as_str().unwrap(),
        token: input["token"].as_str().unwrap(),
        model_tag: input["modelTag"].as_str().unwrap(),
        window: input["modelContextWindow"].as_u64(),
        instance_binding: instance.as_ref(),
        managed_run_id: input["managedRunId"].as_str(),
        round: authority.as_ref(),
        terminal: terminal.as_ref(),
        continuity: Some(&kept),
        temp_root: None,
        cache_authority: cache_authority(&from["authority"]).as_ref(),
        idle_timeout_ms: codex_home::stream_idle_timeout_ms(&|name| idle[name].as_str().map(str::to_owned)),
    })
}

#[test]
fn the_engines_address_window_and_silence_budget_match_the_frozen_answers() {
    let fx = fixture();
    for row in rows(&fx, "baseUrls") {
        assert_eq!(codex_home::base_url(row["input"].as_str().unwrap(), false).as_deref(), row["output"].as_str(), "{row}");
    }
    for row in rows(&fx, "autoCompact") {
        assert_eq!(codex_home::auto_compact_token_limit(row["window"].as_u64().unwrap()), row["limit"], "{row}");
    }
    for row in rows(&fx, "agentLines") {
        assert_eq!(json!(codex_managed::output_token_limit(row["window"].as_u64())), row["limit"], "{row}");
        assert_eq!(json!(codex_managed::local_agent_config_lines(row["window"].as_u64())), row["lines"], "{row}");
    }
    let idle = |env: &Value| codex_home::stream_idle_timeout_ms(&|name| env[name].as_str().map(str::to_owned));
    for row in rows(&fx, "streamIdle") {
        assert_eq!(idle(&row["env"]), row["ms"], "{row}");
    }
    // A mistyped beat or budget never turns the silence limit off or to zero.
    for name in ["CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_MS", "CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS"] {
        for bad in ["", "   ", "abc", "-1", "0"] {
            assert_eq!(idle(&json!({ name: bad })), 60_000, "{name}={bad:?}");
        }
    }
    assert_eq!(idle(&json!({"CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_MS": "99999999999"})), 60_000);
}

#[test]
fn a_round_is_only_bound_to_its_own_operation_and_its_whole_header_map() {
    let fx = fixture();
    for row in rows(&fx, "captures") {
        // The contract version is a constant here, never read from a request.
        if row["name"] == "contract" {
            continue;
        }
        let wanted = &row["expected"];
        let bound = binding(&wanted["binding"]);
        let taken = codex_managed::capture_round(&round(&row["value"]).unwrap(), bound.as_ref(), wanted["roundId"].as_str(), wanted["modelTag"].as_str().unwrap());
        assert_eq!(taken.is_ok(), row["ok"].as_bool().unwrap(), "{}", row["name"]);
        assert_eq!(taken.err(), row["code"].as_str(), "{}", row["name"]);
    }
    let valid = round(&rows(&fx, "captures")[0]["value"]).unwrap();
    for row in rows(&fx, "threadChecks") {
        let config = row.get("config").filter(|config| !config.is_null());
        assert_eq!(codex_managed::check_round_thread_config(&valid, config).err(), row["code"].as_str(), "{}", row["name"]);
    }
    let key = format!("model_providers.{}.http_headers", codex_home::MODEL_PROVIDER_ID);
    let own = &rows(&fx, "threadChecks")[0]["config"];
    for missing in [codex_managed::INSTANCE_HEADER, codex_managed::RUN_HEADER] {
        let mut config = own.clone();
        config[key.as_str()].as_object_mut().unwrap().remove(missing).unwrap();
        assert!(codex_managed::check_round_thread_config(&valid, Some(&config)).is_err(), "without {missing}");
    }
}

#[test]
fn a_codex_binary_is_qualified_by_version_and_digest() {
    let said = |version: &str, sha256: &str, bound: bool| {
        let runtime = TrustedRuntime { version: version.into(), sha256: sha256.into() };
        (codex_managed::qualify_terminal(Some(&runtime)).is_some(), codex_managed::describe_terminal(Some(&runtime), bound))
    };
    let unqualified = |reason: &str, version: Value| json!({"terminalContract": "unqualified", "reason": reason, "codexVersion": version});
    for (version, sha256) in codex_managed::REPLAYED_CODEX_BINARIES {
        assert_eq!(said(version, sha256, true), (true, json!({"terminalContract": "qualified", "codexVersion": version})));
        assert_eq!(said(version, sha256, false), (true, unqualified("instance_binding_missing", json!(version))));
        assert_eq!(said(version, &"0".repeat(64), true), (false, unqualified("codex_binary_not_replayed", json!(version))));
        assert_eq!(said("0.0.1", sha256, true), (false, unqualified("codex_version_not_replayed", json!("0.0.1"))));
        assert_eq!(said("not a version", sha256, true).1["codexVersion"], Value::Null);
    }
    assert!(codex_managed::qualify_terminal(None).is_none());
    assert_eq!(codex_managed::describe_terminal(None, true), unqualified("runtime_unverified", Value::Null));
}

/// A home's file names and config, with each catalog's digest checked against
/// its own bytes and left out: the pinned native catalog moves with Codex.
fn published(home: &Path) -> (Vec<String>, String) {
    let mut config = std::fs::read_to_string(home.join("config.toml")).unwrap();
    let mut names: Vec<_> = std::fs::read_dir(home).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    for name in names.iter_mut() {
        if let Some(digest) = name.strip_prefix("local-model-catalog-").and_then(|rest| rest.strip_suffix(".json")).map(str::to_owned) {
            let bytes = Sha256::digest(std::fs::read(home.join(&*name)).unwrap());
            assert_eq!(digest, bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
            config = config.replace(&digest, "<sha>");
            *name = name.replace(&digest, "<sha>");
        }
    }
    (names, config)
}
fn without_digests(text: &str) -> String {
    regex::Regex::new(r"(local-model-catalog-)[0-9a-f]{64}").unwrap().replace_all(text, "${1}<sha>").into_owned()
}

#[cfg(unix)]
#[test]
fn every_frozen_home_is_written_again_with_the_same_files_and_never_holds_a_rounds_secret() {
    let fx = fixture();
    for row in rows(&fx, "affinities") {
        let input = &row["input"];
        let (base, tag) = (input["baseUrl"].as_str().unwrap(), input["modelTag"].as_str().unwrap());
        let root = input["continuity"]["rootDir"].as_str().unwrap();
        let kept = continuity(&input["continuity"], Path::new(root));
        let authority = cache_authority(&input["continuity"]["authority"]);
        assert_eq!(codex_managed::cache_affinity(base, tag, &kept, authority.as_ref()).as_deref(), row["affinity"].as_str(), "{}", row["name"]);
        let bound = codex_managed::home_binding(base, tag, &kept, authority.as_ref()).map(|(home, scope)| json!({"home": home, "credentialScope": scope}));
        // A conversation or an address that names no home is a refusal's code there.
        let wanted = if row["binding"]["code"].is_string() { &Value::Null } else { &row["binding"] };
        assert_eq!(bound.as_ref().unwrap_or(&Value::Null), wanted, "{}", row["name"]);
    }
    for case in rows(&fx, "homeCases") {
        let name = &case["name"];
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let shown = |path: &str| path.replace(root.to_str().unwrap(), "<root>");
        let made = make(&case["input"], &case["idleEnv"], &root).unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message));
        assert_eq!(shown(made.home.to_str().unwrap()), case["home"].as_str().unwrap(), "{name}");
        assert_eq!(json!(made.env), case["env"], "{name}");
        assert_eq!(made.thread_config.clone().unwrap_or(Value::Null), case["nativeThreadConfig"], "{name}");
        assert_eq!(made.credential_scope, case["identity"]["credentialScope"].as_str().unwrap(), "{name}");
        let (files, config) = published(&made.home);
        assert_eq!(shown(&config), without_digests(case["files"]["config.toml"].as_str().unwrap()), "{name}");
        assert_eq!(files, case["files"].as_object().unwrap().keys().map(|k| without_digests(k)).collect::<Vec<_>>(), "{name}");
        if let Some(authority) = round(&case["input"]["roundRequestAuthority"]) {
            for secret in [&authority.lease_token, &authority.acquisition_id] {
                assert!(!config.contains(secret) && !json!(made.env).to_string().contains(secret.as_str()), "{name}");
                assert!(made.thread_config.as_ref().unwrap().to_string().contains(secret.as_str()), "{name}");
            }
        }
        // A conversation's home outlives the run.
        made.dispose();
        assert!(made.home.join("config.toml").exists(), "{name}");
    }
}

#[test]
fn a_home_that_cannot_be_the_rounds_is_refused_before_anything_is_written() {
    let fx = fixture();
    for case in rows(&fx, "homeErrors") {
        let temp = tempfile::tempdir().unwrap();
        let error = make(&case["input"], &Value::Null, temp.path()).err().unwrap_or_else(|| panic!("{} was accepted", case["name"]));
        assert_eq!((error.code, error.message.as_str()), (case["code"].as_str().unwrap(), case["message"].as_str().unwrap()), "{}", case["name"]);
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0, "{}", case["name"]);
    }
}

/// Each new window publishes its own catalog; the previous one stays for a
/// run still reading it, and an older one is collected.
#[test]
fn a_changed_window_keeps_the_catalog_a_running_conversation_reads() {
    let fx = fixture();
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let mut input = fx["homeCases"][0]["input"].clone();
    let mut named: Vec<String> = Vec::new();
    // Files beside them that only look like a catalog are not collected.
    let others = ["config.toml.tmp".to_owned(), "local-model-catalog.json".into(), "local-model-catalog-abc.json".into(), format!("local-model-catalog-{}.json.bak", "c".repeat(64))];
    for step in rows(&fx, "republish") {
        input["modelContextWindow"] = step["window"].clone();
        input["instanceBinding"]["contextWindowTokens"] = step["window"].clone();
        input["roundRequestAuthority"]["binding"]["contextWindowTokens"] = step["window"].clone();
        let made = make(&input, &Value::Null, &root).unwrap_or_else(|e| panic!("{}", e.message));
        if named.is_empty() {
            others.iter().for_each(|name| std::fs::write(made.home.join(name), "keep").unwrap());
        }
        let config = std::fs::read_to_string(made.home.join("config.toml")).unwrap();
        named.push(regex::Regex::new(r"local-model-catalog-[0-9a-f]{64}\.json").unwrap().find(&config).unwrap().as_str().to_owned());
        let mut kept: Vec<_> = named.iter().rev().take(2).map(String::as_str).chain(["config.toml"]).collect();
        kept.sort();
        kept.dedup();
        let mut files: Vec<_> = std::fs::read_dir(&made.home).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        files.sort();
        files.retain(|name| !others.contains(name));
        assert_eq!(files, kept, "{}", step["window"]);
        assert_eq!(files.len(), step["files"].as_object().unwrap().len(), "{}", step["window"]);
        assert!(others.iter().all(|name| made.home.join(name).exists()), "{}", step["window"]);
    }
}

/// A catalog that cannot be published leaves the config naming the earlier one.
#[test]
fn a_catalog_that_cannot_be_written_leaves_the_earlier_home_working() {
    let fx = fixture();
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let config = |path: &str| format!("model_catalog_json = {path:?}\n");
    codex_managed::publish(home, "first", &config).unwrap();
    let before = std::fs::read(home.join("config.toml")).unwrap();
    let second = Sha256::digest("second").iter().map(|b| format!("{b:02x}")).collect::<String>();
    std::fs::write(home.join(format!("local-model-catalog-{second}.json")), "not the second catalog").unwrap();
    assert_eq!(codex_managed::publish(home, "second", &config).unwrap_err(), fx["collision"]["code"].as_str().unwrap());
    assert_eq!(std::fs::read(home.join("config.toml")).unwrap(), before);
    let first = Sha256::digest("first").iter().map(|b| format!("{b:02x}")).collect::<String>();
    assert_eq!(std::fs::read(home.join(format!("local-model-catalog-{first}.json"))).unwrap(), b"first");
}

/// The silence budget comes from this engine's own heartbeat: a local server
/// gets it, a vendor's endpoint (which has none) keeps Codex's own.
#[test]
fn only_a_loopback_provider_is_given_the_heartbeats_budget_and_no_policy() {
    let local = codex_home::config_toml("http://127.0.0.1:11540/v1", "qwen3.8:27b", None, None, 60_000);
    assert!(local.lines().any(|line| line == "stream_idle_timeout_ms = 60000"), "{local}");
    let vendor = codex_home::GatewayBinding { wire_api: codex_home::WireApi::Chat, provider_label: "Vendor", api_key_env_key: "VENDOR_API_KEY" };
    let gateway = codex_home::config_toml("https://api.vendor.example/v1", "vendor-model", None, Some(&vendor), 60_000);
    assert!(!gateway.contains("stream_idle_timeout_ms"), "{gateway}");
    for ours in ["approval_policy", "sandbox_mode", "instructions"] {
        assert!(!local.contains(ours) && !gateway.contains(ours), "{ours}");
    }
}
