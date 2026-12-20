//! The registry read through FN-2's real owner (synthetic profile, synthetic
//! secrets only) and bound to the run as the incumbent binds it: the Claude
//! `mcp.json` in the profile's `harness-private`, a project server only for a
//! trusted folder, a Codex secret row only through the broker.
use super::*;
use codevalanche_ai_connections::{domain::AiConnections, Context};
use std::path::Path;

struct Registry(Arc<AiConnections>, Context);
impl PluginRegistry for Registry {
    fn launch_plan(&self, harness: &str, workspace_id: &str, root: Option<&str>, home_keys: Option<&BTreeSet<String>>, private_channel: bool) -> Result<Option<Value>, String> {
        fn2_launch_plan(&self.0, &self.1, harness, workspace_id, root, home_keys, private_channel).map(Some)
    }
}

const SECRET: &str = "synthetic-secret-l2-0001";

fn registry_document(project: &Path) -> Value {
    json!({
        "format": "codevalanche.plugin-registry/1",
        "entries": [
            {"id":"mcp:user:tools","kind":"mcp","name":"Local tools","origin":"user","enabled":true,
             "mcp":{"type":"stdio","command":"/opt/tools/mcp","args":["--serve"],"env":{"GITHUB_TOKEN":SECRET}}},
            {"id":"mcp:user:plain","kind":"mcp","name":"Plain server","origin":"user","enabled":true,
             "mcp":{"type":"stdio","command":"/opt/tools/mcp","args":["--plain"],"env":{}}},
            {"id":"mcp:claude-code:proj","kind":"mcp","name":"proj","origin":"claude-code","enabled":true,
             "mcp":{"type":"stdio","command":"/opt/tools/mcp","args":["--proj"],"env":{}},
             "nativeKey":"proj","projectPath":project.to_string_lossy()},
        ]
    })
}

struct World {
    _temp: tempfile::TempDir,
    profile: PathBuf,
    project: PathBuf,
    sources: PluginSources,
}
fn world(broker: Option<BrokerCommand>) -> World {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let project = temp.path().join("work/project");
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(profile.join("plugins-registry.json"), serde_json::to_vec_pretty(&registry_document(&project)).unwrap()).unwrap();
    let env = BTreeMap::from([("HOME".to_owned(), temp.path().join("home").to_string_lossy().into_owned())]);
    let (owner, context) = super::super::agents_owners_ai::tests::synthetic(&profile, env);
    let sources = PluginSources { registry: Arc::new(Registry(owner, context)), user_data: Some(profile.clone()), broker };
    World { _temp: temp, profile, project, sources }
}
fn scope(root: &Path) -> RunScope {
    RunScope {
        tenant_id: "tenant".into(),
        actor_id: "actor".into(),
        workspace_id: "ws_l2".into(),
        workspace_root: root.to_owned(),
        conversation_id: "conv".into(),
    }
}
fn mcp_config(args: &[String]) -> PathBuf {
    assert_eq!(args[0], "--mcp-config", "{args:?}");
    assert_eq!(args.len(), 2, "{args:?}");
    PathBuf::from(&args[1])
}

#[test]
fn claude_gets_the_private_mcp_json_and_a_project_server_only_when_trusted() {
    let world = world(None);
    let trusted = claude(Some(&world.sources), &scope(&world.project), true);
    let file = mcp_config(&trusted.extra_args);
    let run_dir = file.parent().unwrap().to_owned();
    assert_eq!(run_dir.parent().unwrap(), world.profile.join("harness-private"));
    assert!(run_dir.file_name().unwrap().to_string_lossy().starts_with("codevalanche-plugins-"));
    let document: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let names: Vec<&String> = document["mcpServers"].as_object().unwrap().keys().collect();
    assert_eq!(names, ["Local tools", "Plain server", "proj"]);
    // The sign-in reaches the run only through the owner-only file.
    assert_eq!(document["mcpServers"]["Local tools"]["env"]["GITHUB_TOKEN"], SECRET);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let run = trusted.run.unwrap();
    assert_eq!(run.server_names, ["Local tools", "Plain server", "proj"]);
    assert_eq!(run.reuse["servers"], json!(["Local tools", "Plain server", "proj"]));
    drop(run);
    assert!(!run_dir.exists(), "the run's files go with the run");

    let untrusted = claude(Some(&world.sources), &scope(&world.project), false);
    let document: Value = serde_json::from_slice(&std::fs::read(mcp_config(&untrusted.extra_args)).unwrap()).unwrap();
    assert!(document["mcpServers"].get("proj").is_none(), "an untrusted folder's own server is not launched");
    assert_eq!(untrusted.run.unwrap().server_names, ["Local tools", "Plain server"]);
}

#[test]
fn claude_without_a_profile_writes_to_the_shared_private_temp_root() {
    let mut world = world(None);
    world.sources.user_data = None;
    let launch = claude(Some(&world.sources), &scope(&world.project), false);
    // `ensureCodevalancheDesktopPluginPrivateDirectory(null)`: the owner-only
    // `codevalanche-plugin-private` under the temp directory; the person's own
    // server env still reaches the run (only connected services need the
    // profile's private channel), never the argv.
    let file = mcp_config(&launch.extra_args);
    assert_eq!(file.parent().unwrap().parent().unwrap(), std::env::temp_dir().join("codevalanche-plugin-private"));
    assert!(!launch.extra_args.join("\n").contains(SECRET));
    let run_dir = file.parent().unwrap().to_owned();
    drop(launch.run);
    assert!(!run_dir.exists());
    assert!(claude(None, &scope(&world.project), true).extra_args.is_empty());
}

#[test]
fn codex_routes_a_secret_row_through_the_broker_and_refuses_without_one() {
    let broker = BrokerCommand { command: "/opt/codevalanche/bridge".into(), args: vec![BROKER_FLAG.into()] };
    let world = world(Some(broker));
    let environment = BTreeMap::from([("CODEX_HOME".to_owned(), world.profile.join("no-codex-home").to_string_lossy().into_owned())]);
    let launch = codex_with_environment(&world.sources, &scope(&world.project), &environment).unwrap();
    let config = launch.thread_config.as_object().unwrap();
    assert_eq!(config["mcp_servers.Local_tools.command"], "/opt/codevalanche/bridge");
    let args = config["mcp_servers.Local_tools.args"].as_array().unwrap();
    assert_eq!(args[0], BROKER_FLAG);
    let file = PathBuf::from(args[1].as_str().unwrap());
    assert!(file.starts_with(world.profile.join("harness-private")));
    assert!(std::fs::read_to_string(&file).unwrap().contains(SECRET));
    // The secret never rides the app-server's argv or the thread config.
    assert!(!launch.app_server_args.join(" ").contains(SECRET));
    assert!(!launch.thread_config.to_string().contains(SECRET));
    assert_eq!(config["mcp_servers.Plain_server.command"], "/opt/tools/mcp");
    drop(launch.run);
    assert!(!file.exists());

    let mut bare = world;
    bare.sources.broker = None;
    let refused = codex_with_environment(&bare.sources, &scope(&bare.project), &environment).err().unwrap();
    assert_eq!(refused.code, "codex_mcp_private_broker_unavailable");
}

#[test]
fn codex_overrides_only_what_the_launch_home_defines() {
    let world = world(Some(BrokerCommand { command: "/opt/b".into(), args: vec![BROKER_FLAG.into()] }));
    let native = |key: &str| json!({"id":format!("mcp:codex:{key}"),"kind":"mcp","name":key,"origin":"codex","enabled":false,
        "mcp":{"type":"stdio","command":"/opt/tools/mcp","args":[],"env":{}},"nativeKey":key});
    let document = json!({"format":"codevalanche.plugin-registry/1","entries":[native("known"), native("absent")]});
    std::fs::write(world.profile.join("plugins-registry.json"), serde_json::to_vec(&document).unwrap()).unwrap();
    let home = world.profile.join("codex-home");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("config.toml"), "[mcp_servers.known]\ncommand = \"/opt/native\"\n").unwrap();
    let environment = BTreeMap::from([("CODEX_HOME".to_owned(), home.to_string_lossy().into_owned())]);
    let launch = codex_with_environment(&world.sources, &scope(&world.project), &environment).unwrap();
    assert_eq!(launch.thread_config, json!({"mcp_servers.known.enabled": false}));
    assert!(launch.app_server_args.is_empty());
}

#[test]
fn f97_an_acp_agent_gets_the_persons_own_servers_but_no_project_rows() {
    let world = world(None);
    let servers = acp(Some(&world.sources), &scope(&world.project));
    let names: Vec<&String> = servers.as_object().unwrap().keys().collect();
    assert_eq!(names, ["Local tools", "Plain server"], "a project's own server needs its folder trusted, as for Claude Code");
    assert_eq!(servers["Plain server"], json!({"command": "/opt/tools/mcp", "args": ["--plain"]}));
    // The person's own server keeps the value it needs; it goes to that server's definition only.
    assert_eq!(servers["Local tools"]["env"]["GITHUB_TOKEN"], SECRET);
    assert_eq!(acp(None, &scope(&world.project)), json!({}), "no registry, nothing added");
}
/// Astra 3 Dec 2026, Z7 P2: an empty configuration, a refused policy and an
/// unreadable registry used to look the same to a run (no servers, no word
/// why). Each now has its own state, with codes only, never a secret.
#[test]
fn empty_refused_and_unavailable_registries_say_which_one_they_are() {
    let configured = world(None);
    let run = claude(Some(&configured.sources), &scope(&configured.project), true);
    assert_eq!(run.registry, PluginRegistryState::Configured);
    let codex_run = codex_with_environment(&configured.sources, &scope(&configured.project), &BTreeMap::new());
    assert!(matches!(codex_run, Err(_) | Ok(CodexPlugins { registry: PluginRegistryState::Configured, .. })));

    let empty = world(None);
    std::fs::write(empty.profile.join("plugins-registry.json"), br#"{"format":"codevalanche.plugin-registry/1","entries":[]}"#).unwrap();
    let run = claude(Some(&empty.sources), &scope(&empty.project), true);
    assert_eq!(run.registry, PluginRegistryState::Empty);
    assert_eq!(run.registry.diagnostic(), "plugins_empty");

    let malformed = world(None);
    std::fs::write(malformed.profile.join("plugins-registry.json"), b"{ not json").unwrap();
    let run = claude(Some(&malformed.sources), &scope(&malformed.project), true);
    assert!(matches!(&run.registry, PluginRegistryState::PolicyRefused(code) if code.starts_with("plugin_policy_")), "{:?}", run.registry);
    assert!(run.extra_args.is_empty(), "a refused policy adds nothing");

    struct Broken;
    impl PluginRegistry for Broken {
        fn launch_plan(&self, _: &str, _: &str, _: Option<&str>, _: Option<&BTreeSet<String>>, _: bool) -> Result<Option<Value>, String> {
            Err(format!(r"cannot read C:\Users\someone\profile with {SECRET}"))
        }
    }
    let broken = PluginSources { registry: Arc::new(Broken), user_data: None, broker: None };
    let run = claude(Some(&broken), &scope(&empty.project), true);
    assert_eq!(run.registry, PluginRegistryState::Unavailable);
    assert!(run.extra_args.is_empty());
    let diagnostic = run.registry.diagnostic();
    assert_eq!(diagnostic, "plugins_unavailable:plugin_registry_unavailable");
    assert!(!diagnostic.contains(SECRET) && !diagnostic.contains("someone"));
    let codex_run = codex_with_environment(&broken, &scope(&empty.project), &BTreeMap::new()).ok().expect("no plugins, no refusal");
    assert_eq!(codex_run.registry, PluginRegistryState::Unavailable);

    struct Absent;
    impl PluginRegistry for Absent {
        fn launch_plan(&self, _: &str, _: &str, _: Option<&str>, _: Option<&BTreeSet<String>>, _: bool) -> Result<Option<Value>, String> {
            Ok(None)
        }
    }
    let absent = PluginSources { registry: Arc::new(Absent), user_data: None, broker: None };
    assert_eq!(claude(Some(&absent), &scope(&empty.project), true).registry, PluginRegistryState::NoRegistry);
    assert_eq!(claude(None, &scope(&empty.project), true).registry, PluginRegistryState::NoRegistry);
}
