//! Replays scripts/fn3/codex-home-oracle.mts: Codex separate history (Node
//! commit 6d2a1f761) over synthetic homes. The GET `codex/history-separation`
//! body, the home a run resolves, the home one conversation continues in and
//! the thread store's home digests.
//! No real ~/.codex is read: HOME points into a scratch folder.
use codevalanche_agent_runtime::runtime::plan_stores::codex_threads;
use codevalanche_ai_connections::accounts::codex_home;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json")).unwrap()
}

struct NoTransport;
impl codevalanche_ai_connections::HttpTransport for NoTransport {
    fn execute(&self, _: codevalanche_ai_connections::HttpRequest) -> Result<codevalanche_ai_connections::HttpResponse, codevalanche_ai_connections::TransportError> {
        Err(codevalanche_ai_connections::TransportError::Upstream)
    }
}
struct NoCustody;
impl codevalanche_ai_connections::SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("none".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("none".into())
    }
}

fn write_auth(fixture: &Value, home: &Path, auth: &str, root: &Path) {
    if auth == "none" {
        return;
    }
    std::fs::create_dir_all(home).unwrap();
    let file = home.join("auth.json");
    match auth {
        "dir" => std::fs::create_dir(&file).unwrap(),
        "symlink" => {
            let target = root.join("elsewhere-auth.json");
            std::fs::write(&target, fixture["auth"]["ready-a"].as_str().unwrap()).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&target, &file).unwrap();
            #[cfg(windows)]
            std::os::windows::fs::symlink_file(&target, &file).unwrap();
        }
        kind => {
            std::fs::write(&file, fixture["auth"][kind].as_str().unwrap()).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
            }
        }
    }
}

fn rel(root: &Path, path: Option<PathBuf>) -> Value {
    match path {
        None => Value::Null,
        Some(path) => {
            let relative = path.strip_prefix(root).expect("inside the case root");
            let parts: Vec<_> = relative.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
            Value::String(if parts.is_empty() { ".".into() } else { parts.join("/") })
        }
    }
}

#[test]
fn codex_native_session_keeps_account_home_when_history_preference_changes() {
    use codevalanche_ai_connections::accounts::{process, profiles::{self, Provider}};

    let fixture = fixture();
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required")).unwrap();
    let root = temp.path();
    let (home, user_data) = (root.join("home"), root.join("user-data"));
    let own = user_data.join("providers").join("codex-subscription");
    let shared = home.join(".codex");
    write_auth(&fixture, &own, "ready-a", root);
    write_auth(&fixture, &shared, "expired-a", root);
    let env = BTreeMap::from([
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("USERPROFILE".to_owned(), home.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned()),
    ]);
    let context = codevalanche_ai_connections::Context::new(user_data.clone(), env, 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).unwrap();
    assert!(codex_home::separated(&context));
    assert_eq!(codex_home::resolve(&context), Some(own.clone()));
    assert_eq!(process::codex_account_home(&context, None), own);
    assert_eq!(profiles::capacity(&context, Provider::Codex, 0)["connectionCount"], 1);

    std::fs::write(user_data.join("codex-history-separation.json"), fixture["separationFiles"]["shared"].as_str().unwrap()).unwrap();
    assert_eq!(codex_home::resolve(&context).as_deref(), Some(shared.as_path()));
    assert_eq!(process::codex_account_home(&context, None), own);
    assert_eq!(codex_home::write_home(&context, &shared).unwrap(), own);
}

#[test]
fn codex_native_session_automatic_uses_the_existing_sign_in_error() {
    use codevalanche_agent_runtime::provider_routes::native_default::{capture, validated_root, Launch, Validation};
    use codevalanche_ai_connections::{
        configured::{fsx, identity},
        feed::default_run::{Input, NativeDefaultRun},
        Context,
    };
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required")).unwrap();
    let app = temp.path().join("app");
    let personal = temp.path().join("personal");
    let terminal = personal.join(".codex");
    fsx::ensure_private_directory(&app).unwrap();
    fsx::ensure_private_directory(&terminal).unwrap();
    write_auth(&fixture(), &terminal, "ready-a", temp.path());
    let show = |path: &Path| path.to_string_lossy().into_owned();
    let app_text = show(&app);
    let connection = identity::ensure_slot(&identity::Env::new(Some(&app_text)), "codex-primary").unwrap();
    let command = temp.path().join("synthetic-cli.exe");
    std::fs::write(&command, b"configuration fingerprint fixture").unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app_text),
        ("CODEX_HOME".into(), show(&terminal)),
        ("HOME".into(), show(&personal)),
        ("USERPROFILE".into(), show(&personal)),
    ]);
    let ctx = Context::new(app.clone(), env, 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).unwrap();
    let input = Input {
        choice: codevalanche_ai_connections::json::json!({"kind":"agent_default","connectionId":connection,"driverId":"codex","harnessId":"codex"}),
        driver_id: "codex".into(),
        harness_id: "codex".into(),
        workspace_root: None,
        command: Some(show(&command)),
    };
    let choice = codevalanche_ai_connections::json_compat::to_host(&input.choice);
    let workspace = show(temp.path());
    let root_ref = format!("local:{workspace}");
    let launch = Launch {
        driver_id: "codex",
        harness_id: "codex",
        choice: &choice,
        workspace_root: &workspace,
        command: input.command.as_deref(),
    };
    assert_eq!(NativeDefaultRun::capture(&ctx, &input).err(), Some("codex_cli_not_signed_in"));
    assert_eq!(
        capture(&ctx, &ctx.env, &launch).err().unwrap().code,
        "codex_cli_not_signed_in",
    );
    let validation = Validation {
        owned: &choice,
        selected: &choice,
        harness_turn: false,
        root_ref: Some(&root_ref),
        workspace_root: Some(&workspace),
    };
    assert_eq!(validated_root(&ctx, &ctx.env, &validation), Some(workspace));

    assert!(!app.join("codex-run-homes").exists());
    let own = app.join("providers").join("codex-subscription");
    write_auth(&fixture(), &own, "ready-a", temp.path());
    let run = NativeDefaultRun::capture(&ctx, &input).unwrap();
    let home = Path::new(&run.env()["CODEX_HOME"]);
    assert_eq!(home, own);
    assert_eq!(run.env()["CODEVALANCHE_DESKTOP_CODEX_HOME"], show(home));
    assert_eq!(codex_home::ready_account(home).as_deref(), Some("acct-a"));
    assert!(run.assert_current().is_ok());

    let legacy_native = app.join("providers").join("codex-legacy-native");
    write_auth(&fixture(), &legacy_native, "ready-b", temp.path());
    let mut explicit = ctx.clone();
    explicit.env.insert("CODEVALANCHE_DESKTOP_CODEX_HOME".into(), show(&legacy_native));
    assert_eq!(codevalanche_ai_connections::accounts::process::codex_account_home(&explicit, None), legacy_native);
    let explicit_run = NativeDefaultRun::capture(&explicit, &input).unwrap();
    assert_eq!(explicit_run.env()["CODEX_HOME"], show(&legacy_native));
    assert_eq!(codex_home::ready_account(&legacy_native).as_deref(), Some("acct-b"));

    std::fs::rename(home, app.join("previous")).unwrap();
    std::fs::create_dir(home).unwrap();
    assert!(run.assert_current().is_err());
    assert!(!home.join("auth.json").exists(), "checking the lease must not prepare it again");
}

#[test]
fn codex_write_home_rejects_a_generated_path_redirected_to_terminal() {
    use codevalanche_agent_runtime::provider_routes::codex_home::{home_binding, Continuity};

    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required")).unwrap();
    let app = temp.path().join("app");
    let terminal = temp.path().join("personal").join(".codex");
    std::fs::create_dir(&app).unwrap();
    std::fs::create_dir_all(&terminal).unwrap();
    let sentinel = terminal.join("terminal-thread");
    std::fs::write(&sentinel, b"terminal thread").unwrap();
    let before = std::fs::metadata(&sentinel).unwrap().modified().unwrap();
    let continuity = Continuity {
        root_dir: &app,
        workspace_id: "fixture-workspace",
        conversation_id: "fixture-conversation",
        driver_id: None,
        connection_id: None,
        credential_scope: None,
    };
    let planned = || home_binding("http://127.0.0.1:3301", &continuity, false);
    let (home, _) = planned().unwrap();
    assert!(home.starts_with(&app));
    let link = app.join("codex-local-homes");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&terminal, &link).unwrap();
    #[cfg(windows)]
    {
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:SOL14_LINK -Target $env:SOL14_TARGET | Out-Null"])
            .env("SOL14_LINK", &link)
            .env("SOL14_TARGET", &terminal)
            .status().unwrap();
        assert!(status.success());
    }
    assert!(planned().is_none());
    assert_eq!(std::fs::read(&sentinel).unwrap(), b"terminal thread");
    assert_eq!(std::fs::metadata(&sentinel).unwrap().modified().unwrap(), before);
    assert_eq!(std::fs::read_dir(&terminal).unwrap().count(), 1);
}

#[test]
fn m10_configured_primary_keeps_its_reference_when_another_app_session_is_used() {
    use codevalanche_ai_connections::{
        accounts::process,
        configured::identity::{self, Env},
        feed::run_source::NativeRunSource,
        Context,
    };
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("synthetic test root")).unwrap();
    let app = temp.path().join("app");
    let os_home = temp.path().join("fixture-os");
    let source = app.join("providers").join("codex-subscription");
    let ready = app.join("codex-account-profiles").join("acct_00000001");
    let another = app.join("codex-account-profiles").join("acct_00000002");
    write_auth(&fixture(), &source, "expired-a", temp.path());
    write_auth(&fixture(), &another, "ready-b", temp.path());
    let show = |path: &Path| path.to_string_lossy().into_owned();
    let app_text = show(&app);
    let connection = identity::ensure_slot(&Env::new(Some(&app_text)), "codex-primary").unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app_text),
        ("CODEX_HOME".into(), show(&source)),
        ("HOME".into(), show(&os_home)),
        ("USERPROFILE".into(), show(&os_home)),
    ]);
    let new_context = |env| Context::new(app.clone(), env, 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).unwrap();
    let ctx = new_context(env.clone());
    assert_eq!(process::codex_account_home(&ctx, None), source);
    let original = NativeRunSource::capture(&ctx, &connection, "codex", None).unwrap();
    assert_eq!(codex_home::write_home_for_account(&ctx, &source, |account| account == "acct-a").err(), Some(codex_home::SIGN_IN_REQUIRED));
    write_auth(&fixture(), &ready, "ready-a", temp.path());
    let before = [&source, &ready, &another].map(|p| std::fs::read(p.join("auth.json")).unwrap());
    let selected = codex_home::write_home_for_account(&ctx, &source, |account| account == "acct-a").unwrap();
    assert_eq!(selected, ready);
    for _ in 0..2 {
        let mut bound = env.clone();
        codex_home::set_write_home(&mut bound, &selected).unwrap();
        bound.insert(codex_home::RUN_AUTH_SOURCE_HOME.into(), show(&source));
        let reopened = new_context(bound);
        let source_lease = NativeRunSource::capture(&reopened, &connection, "codex", Some(original.source_reference()))
            .expect("using the ready session should preserve the configured source reference");
        assert!(source_lease.assert_current().is_ok());
        assert_eq!(Path::new(&reopened.env["CODEX_HOME"]), ready);
    }
    assert_eq!([&source, &ready, &another].map(|p| std::fs::read(p.join("auth.json")).unwrap()), before);
    println!("configured source preserved across fresh contexts with a different same-account write home");
}
