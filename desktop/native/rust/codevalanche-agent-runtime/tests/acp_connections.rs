//! L5d: the ACP connections module against Node's real code
//! (`scripts/fn3/acp-connections-oracle.mts` writes the vectors).
use codevalanche_agent_runtime::acp_connections::{
    admission, environment, policy, session, store, verify,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

#[cfg(unix)]
#[path = "support/child_witness.rs"]
mod child_witness;

fn vectors() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/fixtures/fn3-agent-runtime/acp-connections-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("json")
}
fn methods(value: &Value) -> Vec<policy::AuthMethod> {
    policy::auth_methods(value.as_array().expect("array"))
}

fn string_map(value: &Value) -> BTreeMap<String, String> {
    value
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
        .collect()
}

fn substitute_path(text: &str, directory: &str) -> String {
    if let Some(relative) = text.strip_prefix("$DIR/") {
        let mut path = std::path::PathBuf::from(directory);
        for component in relative.split('/') {
            path.push(component);
        }
        path.to_string_lossy().into_owned()
    } else {
        text.replace("$DIR", directory)
    }
}

fn substitute_directory(value: &Value, directory: &str) -> Value {
    match value {
        Value::String(text) => Value::String(substitute_path(text, directory)),
        Value::Array(values) => Value::Array(
            values.iter().map(|value| substitute_directory(value, directory)).collect(),
        ),
        Value::Object(fields) => Value::Object(
            fields.iter().map(|(key, value)| (key.clone(), substitute_directory(value, directory))).collect(),
        ),
        value => value.clone(),
    }
}

#[test]
fn fixture_paths_are_substituted_as_json_values_without_changing_other_bytes() {
    let directory = "C:\\scratch\\native \"quoted\"";
    let template = serde_json::json!({
        "command": "$DIR/agent.bin",
        "args": ["$DIR/package/cli.js", "--mode", "keep\\backslash"],
        "nested": {"hash": "unchanged", "enabled": true},
        "absent": null
    });
    let actual = substitute_directory(&template, directory);
    assert_eq!(actual["command"], Path::new(directory).join("agent.bin").to_string_lossy().as_ref());
    assert_eq!(actual["args"][0], Path::new(directory).join("package").join("cli.js").to_string_lossy().as_ref());
    assert_eq!(actual["args"][1], "--mode");
    assert_eq!(actual["args"][2], "keep\\backslash");
    assert_eq!(actual["nested"], template["nested"]);
    assert_eq!(actual["absent"], Value::Null);
    assert_eq!(serde_json::from_str::<Value>(&actual.to_string()).unwrap(), actual);
}
fn source() -> BTreeMap<String, String> {
    let pairs = [
        ("PATH", "/usr/bin"),
        ("HOME", "/home/real"),
        ("LANG", "C"),
        ("GITHUB_TOKEN", "ghp_secret"),
        ("AWS_ACCESS_KEY_ID", "a"),
        ("NPM_TOKEN", "n"),
        ("MY_API_KEY", "k"),
        ("OPENAI_API_KEY", "o"),
        ("OPENAI_BASE_URL", "http://x"),
        ("KIMI_API_KEY", "k"),
        ("PI_X", "1"),
        ("CURSOR_Y", "1"),
        ("NODE_COMPILE_CACHE", "/c"),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", "/profile"),
        ("CREATOR_X", "1"),
        ("NODE_OPTIONS", "--x"),
        ("ELECTRON_RUN_AS_NODE", "1"),
        ("NEXT_PRIVATE_X", "1"),
        ("NODE_ENV", "production"),
        ("AZURE_CLIENT_SECRET", "z"),
        ("AZURE_REGION", "west"),
        ("CLAUDE_CONFIG_DIR", "/c"),
        ("TEMP", "/t"),
        ("DATABASE_URL", "postgres://x"),
        (
            "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA",
            r#"{"v":1,"added":["OPENAI_API_KEY","NODE_ENV"],"original":{}}"#,
        ),
    ];
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

#[test]
fn executables_are_re_hashed_before_launch() {
    for row in vectors()["verify"].as_array().unwrap() {
        let name = row["name"].as_str().unwrap();
        let profile = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(profile.path()).unwrap();
        let dir = root.join("acp-installs").join(name);
        for (file, content) in row["layout"].as_object().unwrap() {
            std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
            std::fs::write(dir.join(file), content.as_str().unwrap()).unwrap();
        }
        if let Some(link) = row["symlink"].as_str() {
            #[cfg(unix)]
            std::os::unix::fs::symlink(dir.join("real.bin"), dir.join(link)).unwrap();
        }
        if name == "outside_root" {
            std::fs::write(root.join("outside.bin"), "bytes").unwrap();
        }
        let outside = root.join("outside.bin").to_string_lossy().into_owned();
        let template = &row["template"];
        let npx = template["installation"]["distribution"] == "npx";
        // The oracle ran with its own temp profile; its files map onto this one.
        let substitute = |text: &str| {
            if name == "outside_root" {
                outside.clone()
            } else {
                substitute_path(text, dir.to_str().unwrap())
            }
        };
        let mut installation = substitute_directory(&template["installation"], dir.to_str().unwrap());
        let mut command = substitute(template["command"].as_str().unwrap());
        if name == "outside_root" {
            installation["command"] = Value::String(outside.clone());
        }
        if npx {
            // The package script is what is pinned; the interpreter is the person's node.
            command = "node".into();
            installation["command"] = Value::String("node".into());
        }
        let args: Vec<String> = template["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| substitute(a.as_str().unwrap()))
            .collect();
        let got = verify::assert_executable(
            &root,
            &command,
            &args,
            (!installation.is_null()).then_some(&installation),
        );
        match row["error"].as_str() {
            Some(code) => assert_eq!(got, Err(code), "{name}"),
            None => assert_eq!(got, Ok(()), "{name}"),
        }
    }
}

#[test]
fn a_session_record_is_written_and_read_back_with_its_binding() {
    let profile = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(profile.path()).unwrap();
    let scope = session::Scope {
        workspace_id: "ws1",
        conversation_id: "c1",
        workspace_root: Path::new("/work/b"),
        connection_id: "cvconn_00000000-0000-4000-8000-000000000001",
        actor_kind: "local_user",
        actor_id: "u1",
        account_id: None,
    };
    let first = session::prepare(&root, &scope).unwrap();
    assert_eq!(first.session_id, None);
    session::write_session(&first.home, &first.binding, "sess-1").unwrap();
    assert_eq!(
        session::prepare(&root, &scope)
            .unwrap()
            .session_id
            .as_deref(),
        Some("sess-1")
    );
    // A record bound to another conversation is refused, not adopted.
    std::fs::write(
        first.home.join("session.json"),
        r#"{"binding":"other","driverId":"acp","sessionId":"x"}"#,
    )
    .unwrap();
    assert_eq!(
        session::prepare(&root, &scope).err(),
        Some("dedicated_native_session_record_invalid")
    );
}

/// V16: whatever agent the person connects, its process holds none of the
/// app's own; Antigravity, Cursor, Grok and Kimi run on their own sign-in.
#[test]
#[cfg(unix)]
fn a_connected_agents_process_holds_nothing_of_the_apps_own() {
    let env = child_witness::inside_the_app(&source());
    let home = Path::new("/nonexistent/home");
    let none = Vec::<String>::new();
    for agent in ["cursor", "grok-build", "pi", "muse", "kimi-code", "opencode", "antigravity"] {
        let child = environment::dedicated_environment(agent, home, &env, Some("openai")).unwrap();
        assert_eq!(child_witness::reached(&child, &[]), none, "{agent}");
    }
    let person = BTreeMap::from([("THEIR_OWN_TOKEN".to_owned(), "set in the connection".to_owned())]);
    let child = environment::acp_environment(&env, home, &person, false).unwrap();
    assert_eq!(child_witness::reached(&child, &[]), none, "an agent added by hand");
    assert!(child.contains_key("THEIR_OWN_TOKEN"), "what the connection sets is handed on");
}
