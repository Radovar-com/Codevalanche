//! What an agent's connection may keep and hand on: no key in its saved arguments or settings,
//! none of the person's own keys in a generic agent's process, no download for a pin that is wrong.
use codevalanche_agent_runtime::{
    acp_connections::{environment, store, writer},
    acp_setup::{artifact_install, flow},
};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::BTreeMap,
    path::{Path, PathBuf},
};

const REQUEST: &str = "00000000-0000-4000-9000-000000000001";

/// Fake tokens are assembled at run time so no scanner stops at this file.
fn token(prefix: &str) -> String {
    format!("{prefix}{}", "A5".repeat(20))
}
fn profile() -> (tempfile::TempDir, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    (temp, root)
}
fn command() -> String {
    std::env::current_exe().unwrap().to_string_lossy().into_owned()
}
fn launch(args: Value, environment: Value) -> Value {
    json!({"command": command(), "args": args, "environment": environment, "credentialConnectionId": null})
}
/// One manual connection, saved: its id and revision.
fn saved(root: &Path) -> (String, u64) {
    let row = writer::create(root, &json!({"requestId": REQUEST, "agentId": "manual:fixture", "label": "Fixture", "registryRevision": null})).unwrap();
    (row["connectionId"].as_str().unwrap().to_owned(), row["revision"].as_u64().unwrap())
}

/// Counts what a setup asks for; a refused request asks for nothing.
#[derive(Default)]
struct Asked(Cell<usize>);
impl flow::Dependencies for Asked {
    fn platform(&self) -> (&str, &str) {
        ("linux", "x64")
    }
    fn dedicated(&self, _: &str) -> Option<flow::Dedicated> {
        None
    }
    fn install_dedicated(&self, _: &flow::Dedicated, _: &Path) -> Result<flow::Installed, String> {
        unreachable!("a manual setup installs nothing")
    }
    fn registry(&self) -> Option<flow::Registry> {
        None
    }
    fn install(&self, _: &Value, _: &Path) -> Result<flow::Installed, String> {
        unreachable!("a manual setup installs nothing")
    }
    fn probe(&self, _: &Value, _: &Path, _: Option<(&str, &str)>, _: Option<&Value>) -> Result<Value, String> {
        self.0.set(self.0.get() + 1);
        Ok(json!({"protocolVersion": 1, "agentInfo": null, "agentCapabilities": {}, "authMethods": [], "observedAt": 1}))
    }
}
fn manual(args: Value, environment: Value) -> Value {
    json!({"kind": "manual", "requestId": REQUEST, "agentId": "fixture", "label": "Fixture", "command": command(), "args": args, "environment": environment})
}

#[test]
fn a_manual_setup_with_a_key_is_refused_before_anything_is_saved_or_started() {
    let (_temp, root) = profile();
    let doors = Asked::default();
    let mut refused = vec![
        (json!(["--api-key", "synthetic"]), json!({})),
        (json!(["--token=synthetic"]), json!({})),
        (json!(["--password", "synthetic"]), json!({})),
        (json!(["--secret=synthetic"]), json!({})),
        (json!([format!("--config={{\"value\":\"{}\"}}", token("sk-"))]), json!({})),
        (json!([]), json!({"OPENAI_API_KEY": "synthetic"})),
    ];
    for prefix in ["sk-", "AIza", "ghp_", "github_pat_", "xai-", "gsk_"] {
        refused.push((json!([token(prefix)]), json!({})));
        // Under an ordinary name the key would still be saved in clear.
        refused.push((json!([]), json!({"FOO": token(prefix)})));
    }
    for (args, environment) in refused {
        let answer = flow::connect(&root, &manual(args.clone(), environment.clone()), &doors);
        assert_eq!(answer.err().map(|e| flow::public_code(&e, true)).as_deref(), Some("acp_request_invalid"), "{args} {environment}");
        assert_eq!(doors.0.get(), 0);
        assert!(!root.join(store::FILE).exists(), "{args} {environment}");
    }
    flow::connect(&root, &manual(json!([]), json!({"FOO": "ordinary literal"})), &doors).unwrap();
    assert_eq!(doors.0.get(), 1);
}

#[test]
fn a_saved_launch_never_takes_a_key_and_the_file_stays_as_it_was() {
    let (_temp, root) = profile();
    let (id, revision) = saved(&root);
    let before = std::fs::read(root.join(store::FILE)).unwrap();
    for candidate in [
        launch(json!(["--api-key=synthetic"]), json!({})),
        launch(json!([]), json!({"OPENAI_KEY": "synthetic"})),
        launch(json!([token("xoxe-")]), json!({})),
        launch(json!([token("xoxo-")]), json!({})),
    ] {
        assert!(writer::update(&root, &id, revision, &json!({"launch": candidate})).is_err(), "{candidate}");
        assert_eq!(std::fs::read(root.join(store::FILE)).unwrap(), before);
    }
    // Ordinary words keep their exact meaning, also those that only look like a key's flag.
    let args = json!(["acp", "literal ; $(no-shell)", "--max-tokens=8192", "--tokenizer", "--token-count", "--secret-file",
        "--password-file", "--api-key-file", "sk-short", "desk-abcdefghijklmnop"]);
    let row = writer::update(&root, &id, revision, &json!({"launch": launch(args.clone(), json!({"LANG": "en"}))})).unwrap();
    assert_eq!(row["launch"]["args"], args);
    assert_eq!(row["launch"]["environment"], json!({"LANG": "en"}));
}

#[test]
fn a_key_an_older_version_saved_is_refused_as_an_argument_and_readable_as_a_setting() {
    let (_temp, root) = profile();
    let (id, revision) = saved(&root);
    writer::update(&root, &id, revision, &json!({"launch": launch(json!([]), json!({"FOO": token("sk-")}))})).unwrap();
    assert_eq!(store::list(&root).unwrap().len(), 1, "one such row must not make every connection unreadable");
    let file = root.join(store::FILE);
    let mut old: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    old["entries"][0]["launch"]["args"] = json!(["--token", "synthetic-old-value"]);
    std::fs::write(&file, old.to_string()).unwrap();
    assert_eq!(store::get(&root, &id), Err("acp_configuration_unavailable"));
}

fn map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect()
}

#[test]
fn a_generic_agent_gets_none_of_the_persons_keys_and_its_own_profile() {
    let withheld = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "GOOGLE_API_KEY", "GITHUB_TOKEN", "gh_token",
        "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AZURE_CLIENT_SECRET", "AZURE_STORAGE_CONNECTION_STRING",
        "AZURE_OPENAI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "HF_TOKEN", "NPM_TOKEN", "CREATOR_DESKTOP_UPDATE_TOKEN",
        "MY_SERVICE_API_KEY", "Some_Token", "DATABASE_PASSWORD", "WEBHOOK_SECRET", "CURSOR_CONFIG_DIR", "OPENCODE_CONFIG",
        "NODE_COMPILE_CACHE", "ANTHROPIC_OAUTH_TOKEN", "Anthropic_Auth_Token", "CLAUDE_CODE_OAUTH_TOKEN", "GEMINI_CLI_HOME",
        "CLAUDE_CONFIG_DIR", "CODEVALANCHE_UPDATE_TOKEN", "NODE_OPTIONS"];
    let kept = [("PATH", "/usr/bin"), ("SystemRoot", "C:\\Windows"), ("AZURE_CONFIG_DIR_HINT", "ordinary"), ("TOKENIZER_NAME", "ordinary"), ("CUSTOM_TOOL_VALUE", "literal")];
    let mut source = map(&kept);
    source.extend(withheld.iter().map(|name| ((*name).to_owned(), "own".to_owned())));
    source.extend(map(&[("HOME", "foreign"), ("USERPROFILE", "foreign")]));
    let (_temp, home) = profile();
    let env = environment::acp_environment(&source, &home, &map(&[("CUSTOM_SETTING", "literal ; $(not evaluated)")]), false).unwrap();
    for name in withheld {
        assert!(!env.keys().any(|key| key.eq_ignore_ascii_case(name)), "{name}");
    }
    for (name, value) in kept {
        assert_eq!(env.get(name).map(String::as_str), Some(value), "{name}");
    }
    assert_eq!(env["CUSTOM_SETTING"], "literal ; $(not evaluated)");
    for name in ["HOME", "USERPROFILE"] {
        assert_eq!(Path::new(&env[name]), home);
    }
    for name in ["APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "TEMP", "TMP"] {
        assert!(Path::new(&env[name]).starts_with(&home) && Path::new(&env[name]) != home, "{name}");
    }
    for name in ["ANTHROPIC_AUTH_TOKEN", "anthropic_oauth_token", "NODE_OPTIONS", "HOME", "USERPROFILE", "GOOGLE_APPLICATION_CREDENTIALS"] {
        assert_eq!(environment::acp_environment(&BTreeMap::new(), &home, &map(&[(name, "forbidden")]), false), Err("acp_environment_override_forbidden"), "{name}");
    }
}

#[test]
fn a_wrong_pin_downloads_nothing() {
    struct Counted(Cell<usize>);
    impl artifact_install::Fetch for Counted {
        fn get(&self, _: &str) -> Result<artifact_install::Response, String> {
            self.0.set(self.0.get() + 1);
            Err("reached".into())
        }
    }
    let (_temp, root) = profile();
    let fetch = Counted(Cell::new(0));
    let pin = json!({"agentId": "grok-build", "version": "1.0.62", "source": "https://registry.npmjs.org/a.tgz", "publisherManifest": "https://registry.npmjs.org/a/1.0.62",
        "format": "file", "command": "bin/agent.exe", "args": ["agent", "stdio"], "checksum": {"algorithm": "sha512", "hex": "0".repeat(128)}});
    let install = |pin: &Value| artifact_install::Artifact::from_json(pin).map_err(str::to_owned)
        .and_then(|pin| artifact_install::install(&root.join("acp-installs"), &pin, &fetch).map(|_| ()));
    for (key, value) in [
        ("checksum", Value::Null),
        ("checksum", json!({"algorithm": "sha256", "hex": "local-hash-is-not-publisher-proof"})),
        ("command", json!("../outside.exe")),
        ("source", json!("http://example.com/agent.exe")),
        ("publisherManifest", json!("file:///foreign")),
        ("compressedCommand", json!("../foreign.br")),
    ] {
        let mut wrong = pin.clone();
        wrong[key] = value.clone();
        assert!(install(&wrong).is_err(), "{key} {value}");
        assert_eq!(fetch.0.get(), 0, "{key} {value}");
        assert!(!root.join("acp-installs").exists());
    }
    assert_eq!(install(&pin), Err("reached".to_owned()));
    assert_eq!(fetch.0.get(), 1);
}
