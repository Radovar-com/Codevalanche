//! V16 (mandate of 23 Dec 2026): nothing the app holds for itself reaches a
//! child process. The environment is the one the shell really builds
//! (`build_sidecar_environment`), with every key its store can load, so a
//! variable the shell starts to add is watched here without being named.
//! A witness child reports variable names only, never a value.
use codevalanche_agent_runtime::provider_routes::env::subscription_child;
use codevalanche_ai_connections::{
    accounts::{process, profiles::Provider},
    native_custody::secrets_store::PROVIDER_ENV_VARS,
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    process::Command,
    sync::Arc,
};

pub(super) const PERSONS_OWN: &str = "V16_PERSONS_OWN";
type Env = BTreeMap<String, String>;

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("offline".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("offline".into())
    }
}

/// The shell's real environment over a person's small one, and the names in it
/// that are the app's: everything the person did not bring.
pub(super) fn app_environment(profile: &Path) -> (Env, BTreeSet<String>) {
    let mut person: Env = std::env::vars()
        .filter(|(name, _)| ["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"].contains(&name.to_uppercase().as_str()))
        .collect();
    person.insert(PERSONS_OWN.into(), "kept".into());
    let brought: BTreeSet<String> = person.keys().cloned().collect();
    let stored = PROVIDER_ENV_VARS.iter().map(|(_, name)| ((*name).to_owned(), "synthetic".to_owned())).collect();
    let app_provided_credentials = crate::sidecar::overlay_app_provided_credentials(&mut person, stored);
    let mut env = crate::sidecar::build_sidecar_environment(
        &crate::sidecar::SidecarConfig {
            app_root: profile.join("app"),
            user_data_path: profile.into(),
            port: 43120,
            launch_token: "a".repeat(64),
            admission_secret: "c".repeat(64),
            session_secret: "b".repeat(64),
            session_cookie: "synthetic".into(),
            settings_path: Some(profile.join("settings.json")),
            packaged_resources: None,
            env_file_overlay: BTreeMap::new(),
            session_mode: "local-owner",
            update_publisher_pins: None,
            app_provided_credentials,
        },
        person,
    )
    .unwrap();
    // `SecretRuntime::snapshot` adds its counter to every owner's copy.
    env.insert("CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION".into(), "1".into());
    let internal = env.keys().filter(|name| !brought.contains(*name) && *name != "NoDefaultCurrentDirectoryInExePath").cloned().collect();
    (env, internal)
}

/// The variable names a witness wrote, one per line.
pub(super) fn witnessed(text: &str) -> BTreeSet<String> {
    text.lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect()
}

/// This test binary as a child: names only.
#[test]
fn witness() {
    if std::env::args().any(|arg| arg == "--nocapture") {
        for (name, _) in std::env::vars_os() {
            println!("V16 {}", name.to_string_lossy());
        }
    }
}
const WITNESS: [&str; 3] = ["native_composition::child_environment_tests::witness", "--exact", "--nocapture"];
fn run(mut command: Command) -> BTreeSet<String> {
    let output = command.output().unwrap();
    assert!(output.status.success());
    let names: BTreeSet<String> = String::from_utf8_lossy(&output.stdout).lines().filter_map(|line| line.rsplit_once("V16 ")).map(|(_, name)| name.trim().to_owned()).collect();
    assert!(names.contains("PATH"), "the witness ran");
    names
}
fn over(env: Env) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(WITNESS).env_clear().envs(env);
    command
}

#[test]
fn no_child_is_handed_what_the_app_holds_for_itself() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let (env, internal) = app_environment(&profile);
    for expected in ["CODEVALANCHE_SESSION_SECRET", "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "CODEVALANCHE_DESKTOP_ADMISSION_SECRET", "AI_USAGE_DIGEST_SECRET", "OPENROUTER_API_KEY", "GROQ_API_KEY"] {
        assert!(internal.contains(expected), "{expected}");
    }
    let ctx = Context::new(profile, env.clone(), 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
    let own = std::env::current_exe().unwrap();
    // Every agent selection, then what each is contractually given.
    let mut routes: Vec<(String, Command, Vec<&str>)> = [
        ("codex", vec![]), ("claude-code", vec![]), ("opencode", vec![]), ("pi", vec![]), ("muse", vec![]), ("acp", vec![]), ("deepseek-harness", vec![]),
        ("gemini-cli", vec!["GEMINI_API_KEY"]), ("zcode", vec!["ZAI_API_KEY"]),
    ]
    .into_iter()
    .map(|(harness, allowed)| (harness.to_owned(), over(subscription_child(harness, &env)), allowed))
    .collect();
    let mut route = |name: &str, command: Command, allowed: Vec<&'static str>| routes.push((name.to_owned(), command, allowed));
    route("project check", over(super::missions::check_environment_from(env.clone()).into_iter().collect()), vec![]);
    route("Codex settings app-server", over(super::codex_sandbox::metadata_environment(&ctx)), vec![]);
    route("Gemini and Kimi sign-in", over(codevalanche_ai_connections::qualification::sign_in_environment(&ctx)), vec![]);
    route("terminal", over(crate::commands::authorities::pty_env::build_environment(&env, &[]).entries.into_iter().collect()), vec![]);
    // The project's own server always knows its address and mode.
    route("preview server", over(codevalanche_workspace_preview::policy::spawn_env(&env)), vec!["NODE_ENV", "PORT", "HOSTNAME"]);
    route("Android tools", over(codevalanche_device_preview::android::real::child_environment(&env.clone().into_iter().collect())), vec!["NODE_ENV"]);
    let accounts = |provider, args: &[&str]| {
        let mut command = process::command_in(&ctx, &own, provider, None, Some(dir.path()), args);
        // The environment is the production one; only the arguments are the witness's.
        let env: Env = command.get_envs().filter_map(|(k, v)| Some((k.to_str()?.to_owned(), v?.to_str()?.to_owned()))).collect();
        command = over(env);
        command
    };
    // Codex's account commands keep the app's paths and switches (the Node
    // oracle `login-launchers-node.json`), never a secret: a name that reads
    // like one is not among them. The counter and the delta hold no value.
    let reads_secret = |name: &str| ["SECRET", "TOKEN", "KEY", "PASSWORD", "DIGEST", "CREDENTIAL"].iter().any(|word| name.contains(word));
    let plain = internal.iter().map(String::as_str).filter(|name| *name == "CODEVALANCHE_DESKTOP_SECRET_RUNTIME_GENERATION" || name == &"NODE_ENV" || name.starts_with("CODEVALANCHE_") && !reads_secret(name));
    let plain: Vec<&'static str> = plain.map(|name| &*name.to_owned().leak()).collect();
    route("Codex account status", accounts(Provider::Codex, &["login", "status"]), [plain.clone(), vec!["PORT", "HOSTNAME"]].concat());
    route("Codex sign-in", accounts(Provider::Codex, &["login"]), [plain, vec!["PORT", "HOSTNAME"]].concat());
    route("Claude account status", accounts(Provider::Claude, &["auth", "status", "--json"]), vec![]);
    let mut leaks = Vec::new();
    for (name, command, allowed) in routes {
        let seen = run(command);
        assert!(name == "terminal" || name == "preview server" || name == "Android tools" || seen.contains(PERSONS_OWN), "{name} keeps the person's own");
        let leaked: Vec<_> = internal.iter().filter(|n| seen.contains(*n) && !allowed.contains(&n.as_str())).cloned().collect();
        for key in allowed.iter().filter(|key| key.ends_with("_API_KEY")) {
            assert!(seen.contains(*key), "{name} is given {key}");
        }
        if !leaked.is_empty() {
            leaks.push(format!("{name}: {leaked:?}"));
        }
    }
    assert!(leaks.is_empty(), "handed to a child:\n{}", leaks.join("\n"));
}
