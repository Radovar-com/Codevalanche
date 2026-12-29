//! Replays the recorded answers of the retired Node launch: for every synthetic registry,
//! FN-2's projection plus `runtime::plugin_launch` give a native run exactly
//! the launch the incumbent's `prepareCodevalancheDesktopPluginLaunchArgs`
//! gave it — the plan, the Claude extra arguments and per-run `mcp.json`
//! (bytes and owner-only mode), the Codex app-server arguments, thread config
//! and private broker configs, the server names — and leaves nothing behind.
//! Also the codex home key reader and the startup problem sentences.
use codevalanche_agent_runtime::runtime::plugin_launch::{self, BrokerCommand, BROKER_FLAG};
use codevalanche_ai_connections::{json_compat, services};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::Path;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/plugin-launch-node.json")).unwrap()
}

/// The incumbent's normalization of paths and ids in the vector.
fn normalize(value: &Value, root: &Path) -> Value {
    let root = root.to_string_lossy().into_owned();
    let uuid = regex::Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
    let pid = regex::Regex::new(r"codevalanche-plugins-\d+-<uuid>").unwrap();
    // On Windows an agent is given the folder without its `\\?\`.
    let roots = [root.as_str(), root.strip_prefix(r"\\?\").unwrap_or(&root)];
    let fallback = std::env::temp_dir().join("codevalanche-plugin-private");
    let fallback_canonical = std::fs::canonicalize(&fallback).unwrap_or_else(|_| fallback.clone());
    let private_path = regex::Regex::new(r"(?:<root>(?:\\+|/)harness-private|/tmp/codevalanche-plugin-private)(?:\\+|/)(?:codevalanche-plugins-<pid>-<uuid>|\.codevalanche-mcp-<uuid>)(?:\\+|/)(?:mcp\.json|owner\.json|broker\.cjs|<uuid>\.json)").unwrap();
    let text = |s: &str| -> String {
        let mut s = s.to_owned();
        for root in roots {
            let escaped = serde_json::to_string(root).unwrap();
            s = s.replace(&escaped[1..escaped.len()-1], "<root>").replace(root, "<root>");
        }
        for prefix in [&fallback_canonical, &fallback] {
            let raw = prefix.to_string_lossy();
            let encoded = serde_json::to_string(raw.as_ref()).unwrap();
            s = s.replace(&encoded[1..encoded.len()-1], "/tmp/codevalanche-plugin-private")
                .replace(raw.as_ref(), "/tmp/codevalanche-plugin-private");
        }
        let s = uuid.replace_all(&s, "<uuid>").into_owned();
        let s = pid.replace_all(&s, "codevalanche-plugins-<pid>-<uuid>").into_owned();
        // Canonicalize only generated private paths, including paths inside
        // JSON argv strings. Ordinary arguments and credential data are exact.
        let s = private_path.replace_all(&s, |path: &regex::Captures<'_>| {
            path[0].replace("\\\\", "/").replace('\\', "/")
        }).into_owned();
        // The incumbent's broker is `node <dir>/broker.cjs <file>`; this one is
        // the shipped bridge in broker mode. Same file, same channel.
        s.replace(&format!("\"{BROKER_FLAG}\""), "\"<root>/harness-private/.codevalanche-mcp-<uuid>/broker.cjs\"")
            .replace("<bridge>", "<node>")
    };
    match value {
        Value::String(s) if s == BROKER_FLAG => json!("<root>/harness-private/.codevalanche-mcp-<uuid>/broker.cjs"),
        Value::String(s) => json!(text(s)),
        Value::Array(a) => Value::Array(a.iter().map(|v| normalize(v, Path::new(&root))).collect()),
        Value::Object(m) => Value::Object(m.iter().map(|(k, v)| (text(k), normalize(v, Path::new(&root)))).collect()),
        other => other.clone(),
    }
}

#[test]
fn generated_path_normalization_preserves_literal_arguments() {
    let root=Path::new(r"C:\fixture-root");
    let path=r"C:\fixture-root\harness-private\codevalanche-plugins-123-12345678-1234-1234-1234-123456789abc\mcp.json";
    let held=Path::new(r"\\?\C:\fixture-root");
    for (root,path) in [(root,path.to_owned()),(held,path.to_owned()),(held,format!(r"\\?\{path}"))] {
        assert_eq!(normalize(&json!(path),root),json!("<root>/harness-private/codevalanche-plugins-<pid>-<uuid>/mcp.json"));
        assert_eq!(normalize(&json!(serde_json::to_string(&vec![path]).unwrap()),root),json!("[\"<root>/harness-private/codevalanche-plugins-<pid>-<uuid>/mcp.json\"]"));
    }
    let literal=r"literal\argument\n";
    assert_eq!(normalize(&json!(literal),root),json!(literal));
}

/// The per-run `mcp.json`: byte-equal, or — when a server's `env`/`headers`
/// order differs (FN-2 keeps those maps sorted; the incumbent keeps insertion
/// order with a connector's `Authorization` last) — the same text with only
/// that inner order differing: server order, field order and every value equal.
fn same_mcp_json(actual: &str, expected: &str, name: &str) {
    if actual == expected {
        return;
    }
    let parse = |text: &str| -> Value { serde_json::from_str(text).unwrap() };
    let (a, e) = (parse(actual), parse(expected));
    assert_eq!(a, e, "{name}: mcp.json values");
    let keys = |v: &Value| -> Vec<(String, Vec<String>)> {
        v["mcpServers"].as_object().unwrap().iter().map(|(k, s)| (k.clone(), s.as_object().unwrap().keys().cloned().collect())).collect()
    };
    assert_eq!(keys(&a), keys(&e), "{name}: mcp.json server and field order");
    let canonical = |v: &Value| -> String {
        let mut v = v.clone();
        for server in v["mcpServers"].as_object_mut().unwrap().values_mut() {
            for part in ["env", "headers"] {
                if let Some(map) = server.get_mut(part).and_then(Value::as_object_mut) {
                    let mut sorted: Vec<(String, Value)> = map.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                    sorted.sort_by(|x, y| x.0.cmp(&y.0));
                    *map = sorted.into_iter().collect();
                }
            }
        }
        serde_json::to_string_pretty(&v).unwrap()
    };
    assert_eq!(canonical(&a), canonical(&e), "{name}: mcp.json text");
    assert_eq!(canonical(&e), canonical(&parse(&serde_json::to_string_pretty(&e).unwrap())));
    // Formatting is the incumbent's: `JSON.stringify(document, null, 2)`.
    assert_eq!(serde_json::to_string_pretty(&e).unwrap(), expected, "{name}: formatting");
}

fn mode(path: &Path) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        format!("{:o}", std::fs::metadata(path).unwrap().permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        "600".into()
    }
}

/// Every frozen launch: the plan, arguments, private files and names a person's
/// servers get, and nothing left on disk once the run is over.
#[test]
fn every_frozen_plugin_launch_is_prepared_the_same() {
    let fixture = fixture();
    let environment: Vec<(String, String)> = fixture["brokerEnv"].as_object().unwrap().iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned())).collect();
    let broker = BrokerCommand { command: "<bridge>".into(), args: vec![BROKER_FLAG.into()] };
    let services = services::Services::default();
    for case in fixture["cases"].as_array().unwrap() {
        let (name, input) = (case["name"].as_str().unwrap(), &case["input"]);
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let private = root.join("harness-private");
        std::fs::create_dir(&private).unwrap();
        // The registry owner has its own JSON type; text is the bridge.
        let owned = |value: &Value| json_compat::from_str(&value.to_string()).unwrap();
        let mut document = services::normalize_registry(owned(&input["document"]));
        let private_root = input["privateRoot"] == true;
        if private_root {
            document = services.apply_launch_credentials(&document, &owned(&input["connectors"]));
        }
        let harness = input["harness"].as_str().unwrap();
        // A Codex home that defines nothing is known to define nothing.
        let home_keys: Option<BTreeSet<String>> = (harness == "codex")
            .then(|| services::codex_toml_mcp_server_keys(input["codexHomeToml"].as_str().unwrap_or("")));
        let projected = services::project_launch(&document, harness, input["workspaceId"].as_str(),
            input["workspaceRoot"].as_str(), home_keys.as_ref(), input["policyRefusal"].as_str());
        let projected = plugin_launch::node_order(&serde_json::from_str(&json_compat::stringify(&projected)).unwrap());
        let mut run;
        let (plan, extra_args) = if harness == "codex" {
            let launch = plugin_launch::prepare_codex(&projected, &private, &broker, &environment, false).unwrap();
            run = launch.run;
            let args = plugin_launch::codex_app_server_args(&launch.plan);
            (launch.plan, args)
        } else {
            let launch = plugin_launch::prepare_claude(&projected, private_root.then_some(private.as_path()));
            run = launch.run;
            (projected, launch.extra_args)
        };
        assert_eq!(normalize(&plan, &root), case["plan"], "{name}: plan");
        assert_eq!(normalize(&plugin_launch::codex_thread_config(&plan), &root), case["threadConfig"], "{name}: thread config");
        assert_eq!(normalize(&json!(extra_args), &root), case["extraArgs"], "{name}: arguments");
        assert_eq!(json!(run.server_names), case["serverNames"], "{name}: names");
        let secret = |text: &str| text.contains("synthetic-secret");
        assert!(!extra_args.iter().any(|arg| secret(arg)) && (harness != "codex" || !secret(&plan.to_string())), "{name}: a secret left its private file");
        let mut files = Vec::new();
        if let Some(at) = extra_args.iter().position(|arg| arg == "--mcp-config") {
            let file = std::path::PathBuf::from(&extra_args[at + 1]);
            same_mcp_json(&std::fs::read_to_string(&file).unwrap(), case["mcpJson"]["text"].as_str().unwrap(), name);
            assert_eq!(mode(&file), case["mcpJson"]["mode"], "{name}: owner-only");
            files.push(file);
        } else {
            assert!(case["mcpJson"].is_null(), "{name}: mcp.json");
        }
        let mut brokers = serde_json::Map::new();
        for (key, value) in plan["codexThreadConfig"].as_object().into_iter().flatten() {
            let Some(server) = key.strip_prefix("mcp_servers.").and_then(|k| k.strip_suffix(".args")) else { continue };
            if value[0] != BROKER_FLAG { continue }
            let file = std::path::PathBuf::from(value[1].as_str().unwrap());
            assert_eq!(mode(&file), "600", "{name}: {server} owner-only");
            brokers.insert(server.into(), serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap());
            files.push(file);
        }
        let expected: serde_json::Map<String, Value> = case["brokers"].as_object().unwrap().iter().map(|(server, row)| {
            let mut config = row["config"].clone();
            // The address of the Node transport modules; the bridge has its own.
            config.as_object_mut().unwrap().remove("sdk");
            (server.clone(), config)
        }).collect();
        assert_eq!(Value::Object(brokers), Value::Object(expected), "{name}: private server files");
        run.cleanup();
        assert!(files.iter().all(|file| !file.exists()), "{name}: a private file outlived its run");
        assert_eq!(std::fs::read_dir(&private).unwrap().count(), 0, "{name}: left behind");
    }
}

#[test]
fn the_frozen_home_keys_and_startup_problems_are_read_the_same() {
    let fixture = fixture();
    for row in fixture["homeKeys"].as_array().unwrap() {
        let home = tempfile::tempdir().unwrap();
        if let Some(text) = row["text"].as_str() {
            std::fs::write(home.path().join("config.toml"), text).unwrap();
        }
        assert_eq!(json!(services::codex_home_mcp_server_keys(home.path())), row["keys"], "{row}");
    }
    let names = |row: &Value| -> Vec<String> { serde_json::from_value(row["names"].clone()).unwrap() };
    for row in fixture["claudeStartup"].as_array().unwrap() {
        let problems = plugin_launch::claude_startup_problems(&row["servers"], &names(row));
        assert_eq!(json!(problems.iter().map(|p| p.to_json()).collect::<Vec<_>>()), row["problems"], "{row}");
        assert_eq!(json!(plugin_launch::describe_startup_problems(&problems)), row["sentence"], "{row}");
    }
    for row in fixture["codexStartup"].as_array().unwrap() {
        let problem = plugin_launch::codex_startup_problem(&row["params"], &names(row));
        assert_eq!(json!(problem.as_ref().map(|p| p.to_json())), row["problem"], "{row}");
    }
}

#[test]
fn an_orphan_of_a_dead_owner_is_collected_and_a_live_one_kept() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mine = plugin_launch::prepare_run_directory(root).unwrap();
    // A pid that cannot be alive, with a matching marker.
    let dead_id = "00000000-0000-4000-8000-000000000001";
    let dead = root.join(format!("codevalanche-plugins-999999999-{dead_id}"));
    std::fs::create_dir(&dead).unwrap();
    std::fs::write(dead.join("owner.json"), json!({"v":1,"pid":999999999u64,"id":dead_id}).to_string()).unwrap();
    std::fs::write(dead.join("mcp.json"), "{}").unwrap();
    // A marker that does not match its name proves nothing.
    let foreign = root.join("codevalanche-plugins-999999998-00000000-0000-4000-8000-000000000002");
    std::fs::create_dir(&foreign).unwrap();
    std::fs::write(foreign.join("owner.json"), json!({"v":1,"pid":1,"id":"x"}).to_string()).unwrap();
    // A legacy directory with no marker is never collected.
    let legacy = root.join("codevalanche-plugins-999999997-00000000-0000-4000-8000-000000000003");
    std::fs::create_dir(&legacy).unwrap();
    // A link under a dead owner's name is not followed.
    #[cfg(unix)]
    let (target, link) = {
        let target = tempfile::tempdir().unwrap();
        let id = "00000000-0000-4000-8000-000000000004";
        std::fs::write(target.path().join("owner.json"), json!({"v":1,"pid":999999996u64,"id":id}).to_string()).unwrap();
        let link = root.join(format!("codevalanche-plugins-999999996-{id}"));
        std::os::unix::fs::symlink(target.path(), &link).unwrap();
        (target, link)
    };
    assert_eq!(plugin_launch::cleanup_orphan_run_files(root), 1);
    #[cfg(unix)]
    assert!(target.path().join("owner.json").exists() && std::fs::symlink_metadata(&link).is_ok());
    assert!(!dead.exists());
    assert!(foreign.exists() && legacy.exists() && mine.exists());
}

#[test]
fn a_secret_with_no_channel_refuses_and_leaves_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let broker = BrokerCommand { command: "bridge".into(), args: vec![BROKER_FLAG.into()] };
    let plan = json!({"harness":"codex","codexConfigOverrides":["mcp_servers.a.enabled=true"],"codexThreadConfig":{"mcp_servers.a.enabled":true,"mcp_servers.a.command":"x","mcp_servers.a.args":[]},"codexSecretEnv":{"K":"synthetic"}});
    assert_eq!(plugin_launch::prepare_codex(&plan, temp.path(), &broker, &[], false).err().as_deref(), Some("codex_mcp_private_credential_unrouted"));
    assert_eq!(plugin_launch::prepare_codex(&plan, Path::new("relative"), &broker, &[], false).err().as_deref(), Some("codex_mcp_private_directory_required"));
    assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
}

fn secret_reuse_plan() -> Value {
    json!({"harness":"codex","codexConfigOverrides":["mcp_servers.fixture.enabled=true"],
        "codexThreadConfig":{"mcp_servers.fixture.enabled":true,"mcp_servers.fixture.command":"fixture-server",
            "mcp_servers.fixture.args":["serve"],"mcp_servers.fixture.env_vars":["FIXTURE_SECRET"]},
        "codexSecretEnv":{"FIXTURE_SECRET":"synthetic-reuse-credential"}})
}
fn prepared_reuse_run(plan:&Value,root:&Path,broker:&BrokerCommand)->codevalanche_agent_runtime::actors::codex::CodexRun {
    use codevalanche_agent_runtime::actors::codex::*;
    let launch=plugin_launch::prepare_codex(plan,root,broker,&[],false).unwrap();
    CodexRun { startup:Default::default(),operation:CodexOperation::Turn,helper:"fixture-helper".into(),args:vec!["app-server".into()],
        initialize:json!({}),thread:ThreadAction::Start(json!({"config":plugin_launch::codex_thread_config(&launch.plan)})),turn:json!({}),
        known_secrets:vec![],base_time_ms:0,image_store:Box::new(||Box::new(|_|codevalanche_codex_adapter::ImageStoreResult::Unavailable)),plugin:Some(launch.run) }
}
#[test]
fn codex_private_plugin_identity_survives_independent_broker_preparations() {
    let root=tempfile::tempdir().unwrap();
    let broker=BrokerCommand{command:"fixture-broker".into(),args:vec![BROKER_FLAG.into()]};
    let plan=secret_reuse_plan();
    let first=prepared_reuse_run(&plan,root.path(),&broker);
    let second=prepared_reuse_run(&plan,root.path(),&broker);
    assert!(match (&first.thread,&second.thread) { (codevalanche_agent_runtime::actors::codex::ThreadAction::Start(a),codevalanche_agent_runtime::actors::codex::ThreadAction::Start(b))=>a!=b,_=>false },"preparations must really allocate independent private broker paths");
    assert!(first.reuse_key()==second.reuse_key(),"equivalent original plugin plans must retain one Codex writer");
    for change in ["credential","server","provider","broker"] {
        let mut changed=plan.clone();
        let mut changed_broker=broker.clone();
        match change {
            "credential"=>changed["codexSecretEnv"]["FIXTURE_SECRET"]=json!("synthetic-replacement-credential"),
            "server"=>changed["codexThreadConfig"]["mcp_servers.fixture.args"]=json!(["different"]),
            "provider"=>changed["codexThreadConfig"]["model_provider"]=json!("different-provider"),
            _=>changed_broker.command="different-broker".into(),
        }
        let other=prepared_reuse_run(&changed,root.path(),&changed_broker);
        assert!(first.reuse_key()!=other.reuse_key(),"changed original credential/provider/launch config must refuse reuse");
    }
}
#[test]
fn codex_plugin_identity_never_normalizes_tampered_projection_or_other_thread_fields() {
    use codevalanche_agent_runtime::actors::codex::ThreadAction;
    let root=tempfile::tempdir().unwrap();
    let broker=BrokerCommand{command:"fixture-broker".into(),args:vec![BROKER_FLAG.into()]};
    let plan=secret_reuse_plan();
    let first=prepared_reuse_run(&plan,root.path(),&broker);
    for field in ["mcp_servers.fixture.command","mcp_servers.fixture.args","mcp_servers.fixture.url","model_provider"] {
        let mut tampered=prepared_reuse_run(&plan,root.path(),&broker);
        if let ThreadAction::Start(config)=&mut tampered.thread { config["config"][field]=json!("tampered"); }
        assert!(first.reuse_key()!=tampered.reuse_key(),"only an exact privately captured projection may normalize");
    }
    let mut missing=prepared_reuse_run(&plan,root.path(),&broker);
    if let ThreadAction::Start(config)=&mut missing.thread { config["config"].as_object_mut().unwrap().remove("mcp_servers.fixture.args"); }
    assert!(first.reuse_key()!=missing.reuse_key(),"missing projected fields must refuse reuse");
}
