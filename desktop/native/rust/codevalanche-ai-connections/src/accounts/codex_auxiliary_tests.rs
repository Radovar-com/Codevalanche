use crate::{
    accounts::AccountService, Context, HttpRequest, HttpResponse, HttpTransport, Request,
    SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::SystemTime,
};

#[cfg(feature = "local-ai")]
#[path = "codex_reconnect_settings_test.rs"]
mod reconnect_settings;

#[cfg(feature = "local-ai")]
#[path = "codex_reconnect_edges_test.rs"]
mod reconnect_edges;


struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("fixture must stay offline")
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("fixture must stay offline")
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("fixture must stay offline")
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    ctx: Context,
    personal: PathBuf,
    app: PathBuf,
    accounts: AccountService,
}

impl Fixture {
    fn new() -> Self {
        let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let temp =
            tempfile::tempdir_in(crate::configured::fsx::realpath(&workspace).unwrap()).unwrap();
        let app_data = temp.path().join("app-data");
        let app = app_data.join("providers").join("codex-subscription");
        let user = temp.path().join("user");
        let personal = user.join(".codex");
        fs::create_dir_all(personal.join("log")).unwrap();
        fs::write(personal.join("auth.json"), b"personal fixture").unwrap();
        fs::write(personal.join("log/events"), b"terminal sentinel\n").unwrap();
        fs::create_dir_all(&app_data).unwrap();
        fs::write(
            app_data.join("codex-history-separation.json"),
            r#"{"format":"codevalanche.desktop.codex_history_separation.v1","separated":false}"#,
        )
        .unwrap();
        let executable = temp.path().join("codex-fixture.exe");
        let source = temp.path().join("codex-fixture.cs");
        fs::write(&source, include_str!("codex_auxiliary_fixture.cs")).unwrap();
        let system_root = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
        let compiler = system_root.join("Microsoft.NET/Framework64/v4.0.30319/csc.exe");
        let output = Command::new(compiler)
            .arg("/nologo")
            .arg(format!("/out:{}", executable.display()))
            .arg(source)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        let env = BTreeMap::from([
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                app_data.display().to_string(),
            ),
            (
                "FN2_CODEX_EXECUTABLE".into(),
                executable.display().to_string(),
            ),
            ("SystemRoot".into(), system_root.display().to_string()),
            ("HOME".into(), user.display().to_string()),
            ("USERPROFILE".into(), user.display().to_string()),
            ("codex_home".into(), personal.display().to_string()),
        ]);
        let ctx = Context::new(
            app_data,
            env,
            1_800_000_000_000,
            Arc::new(Offline),
            Arc::new(Offline),
        )
        .unwrap();
        Self {
            _temp: temp,
            ctx,
            personal,
            app,
            accounts: AccountService::new(),
        }
    }

    fn action(&self, action: &str) -> (u16, Value) {
        let response = self
            .accounts
            .handle(
                &self.ctx,
                &Request::new(
                    "POST",
                    "/api/codevalanche-desktop/codex/auth",
                    json!({"action": action, "accessToken": "fixture"}),
                ),
            )
            .unwrap();
        (
            response.status,
            serde_json::from_slice(&response.body).unwrap(),
        )
    }

    fn capacity(&self) -> Value {
        let response = self
            .accounts
            .handle(
                &self.ctx,
                &Request::new(
                    "GET",
                    "/api/codevalanche-desktop/codex/accounts",
                    Value::Null,
                ),
            )
            .unwrap();
        assert_eq!(response.status, 200);
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        body["capacity"].clone()
    }
}

fn snapshot(home: &Path) -> Vec<(PathBuf, SystemTime, Vec<u8>)> {
    let mut files = Vec::new();
    for entry in fs::read_dir(home).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        let metadata = entry.metadata().unwrap();
        if metadata.file_attributes() & 0x400 != 0 {
            files.push((
                path.clone(),
                metadata.modified().unwrap(),
                fs::read_link(&path).unwrap().into_os_string().into_encoded_bytes(),
            ));
        } else if metadata.is_dir() {
            files.extend(snapshot(&path));
        } else {
            files.push((
                path.clone(),
                metadata.modified().unwrap(),
                fs::read(path).unwrap(),
            ));
        }
    }
    files.sort();
    files
}

#[test]
fn codex_auxiliary_auth_actions_keep_terminal_credentials_and_write_to_the_app() {
    let fixture = Fixture::new();
    let before = snapshot(&fixture.personal);
    assert_eq!(fixture.action("login").0, 202);
    assert_eq!(fixture.action("device_login").0, 202);
    let (code, refresh) = fixture.action("refresh");
    assert_eq!(code, 200);
    assert_eq!(refresh["auth"]["authenticated"], true);
    let withdrawals = crate::accounts::profiles::withdrawals();
    let (code, logout) = fixture.action("logout");
    assert!(crate::accounts::profiles::withdrawals() > withdrawals, "open turns are told");
    assert_eq!(code, 200);
    assert_eq!(logout["auth"]["authenticated"], false);
    assert!(
        !fixture.app.join("auth.json").exists(),
        "logout must remove only the app sign-in"
    );
    assert_eq!(fixture.action("access_token_login").0, 200);
    assert_eq!(fixture.action("switch_account").0, 202);
    assert_eq!(snapshot(&fixture.personal), before);
    assert_eq!(fs::read_to_string(fixture.app.join("log/events")).unwrap(),
        "login\nlogin --device-auth\nlogin status\nlogout\nlogin status\nlogin --with-access-token\nlogout\nlogin status\nlogin\n");
    assert_eq!(fs::read(fixture.app.join("auth.json")).unwrap(), b"fixture");
}

#[test]
fn codex_auxiliary_an_existing_link_cannot_redirect_cli_writes() {
    let fixture = Fixture::new();
    let before = snapshot(&fixture.personal);
    fs::create_dir_all(&fixture.app).unwrap();
    let link = fixture.app.join("log");
    let output = Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&link)
        .arg(fixture.personal.join("log"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let status = fixture.action("login").1;
    let after = snapshot(&fixture.personal);
    fs::remove_dir(link).unwrap();
    assert_eq!(after, before, "the fake CLI wrote through the app junction");
    assert_eq!(status["ok"], false);
}

fn write_codex_auth(home: &Path, account: &str) {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

    let claims = json!({
        "exp": 2000000000,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": account,
            "chatgpt_user_id": "fixture-user"
        }
    });
    let token = format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(claims.to_string()));
    fs::create_dir_all(home).unwrap();
    fs::write(
        home.join("auth.json"),
        json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "id_token": token, "access_token": token,
                "refresh_token": "fixture", "account_id": account
            }
        })
        .to_string(),
    )
    .unwrap();
}

fn observer() -> crate::configured::authentication::Observer {
    use crate::configured::{authentication::Observer, observation::Catalog};
    Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_800_000_000_000)))
}

fn primary_target(ctx: &Context) -> crate::configured::authentication::Target {
    use crate::configured::{
        authentication::Target,
        identity::{self, Env},
    };
    let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let slot = "codex-primary";
    Target::Slot {
        slot,
        connection_id: identity::ensure_slot(&env, slot).unwrap(),
    }
}

fn verify_configured(
    ctx: &Context,
    observer: &crate::configured::authentication::Observer,
    target: &crate::configured::authentication::Target,
) -> (u16, Value) {
    let body = json!({"connectionId": target.connection_id(), "expectedManagedRevision": 0, "intent": "verify"});
    let reply =
        crate::configured::authentication::serve(ctx, observer, body.to_string().as_bytes());
    (reply.status, serde_json::from_str(&reply.body).unwrap())
}

#[test]
fn codex_auxiliary_state_refuses_external_status_before_staging() {
    use crate::accounts::{process, profiles::Provider};

    let fixture = Fixture::new();
    write_codex_auth(&fixture.personal, "terminal-only");
    let before = snapshot(&fixture.personal);
    let executable = process::executable(&fixture.ctx, Provider::Codex).unwrap();
    let result = process::run_in(
        &fixture.ctx,
        &executable,
        Provider::Codex,
        Some(&fixture.personal),
        Some(&fixture.personal),
        &["login", "status"],
        5000,
    );
    assert!(
        result.is_err(),
        "an external source must be refused before starting the CLI"
    );
    assert!(!fixture
        .ctx
        .user_data
        .join(".native-codex-metadata")
        .exists());
    assert_eq!(snapshot(&fixture.personal), before);
}

#[test]
fn codex_auxiliary_state_terminal_only_offers_native_login() {
    use crate::configured::authentication::resolve_source;

    let mut fixture = Fixture::new();
    write_codex_auth(&fixture.personal, "terminal-only");
    fixture
        .ctx
        .env
        .insert("CODEX_HOME".into(), fixture.personal.display().to_string());
    fixture.ctx.env.insert(
        "CODEVALANCHE_DESKTOP_CODEX_HOME".into(),
        fixture.personal.display().to_string(),
    );
    let before = snapshot(&fixture.personal);
    let target = primary_target(&fixture.ctx);
    let observer = observer();
    let current =
        resolve_source(&fixture.ctx, &target).expect("the primary slot exists before login");
    assert!(
        !current.source.credential_present,
        "terminal credentials cannot make the app signed in"
    );
    assert_eq!(current.home, fixture.app);
    assert_eq!(fixture.capacity()["connectionCount"], 0);
    let (code, state) = verify_configured(&fixture.ctx, &observer, &target);
    assert_eq!(code, 200);
    assert_eq!(state["authentication"], "failed");
    assert_eq!(
        fixture.action("refresh").1["auth"]["status"],
        "not_signed_in"
    );
    assert_eq!(fixture.action("login").0, 202);
    assert!(fixture.app.join("auth.json").is_file());
    write_codex_auth(&fixture.app, "app-primary");
    let (code, verified) = verify_configured(&fixture.ctx, &observer, &target);
    assert_eq!(code, 200);
    assert_eq!(verified["authentication"], "verified");
    assert_eq!(fixture.capacity()["connectionCount"], 1);
    assert_eq!(snapshot(&fixture.personal), before);
    assert!(!fixture
        .ctx
        .user_data
        .join(".native-codex-metadata")
        .exists());
}

#[test]
fn codex_auxiliary_state_copied_home_is_not_a_connected_account() {
    use crate::configured::authentication::resolve_source;

    let mut fixture = Fixture::new();
    let prototype = fixture.ctx.user_data.join("codex-run-homes").join("copied");
    write_codex_auth(&fixture.personal, "terminal");
    write_codex_auth(&prototype, "copied");
    let copied_before = snapshot(&prototype);
    let terminal_before = snapshot(&fixture.personal);
    let target = primary_target(&fixture.ctx);
    let observer = observer();
    for name in ["CODEX_HOME", "CODEVALANCHE_DESKTOP_CODEX_HOME"] {
        fixture
            .ctx
            .env
            .insert(name.into(), prototype.display().to_string());
        let current = resolve_source(&fixture.ctx, &target).unwrap();
        assert_eq!(current.home, fixture.app);
        assert!(!current.source.credential_present);
        assert_eq!(
            verify_configured(&fixture.ctx, &observer, &target).1["authentication"],
            "failed"
        );
        assert_eq!(
            fixture.action("refresh").1["auth"]["status"],
            "not_signed_in"
        );
        fixture.ctx.env.remove(name);
    }
    assert!(crate::accounts::process::validate_codex_auxiliary_home(
        &fixture.ctx.user_data,
        &prototype
    )
    .is_err());
    assert_eq!(snapshot(&prototype), copied_before);
    assert_eq!(snapshot(&fixture.personal), terminal_before);
}

#[test]
fn codex_auxiliary_state_reuses_selected_app_session_and_preserves_other_profiles() {
    use crate::{
        accounts::codex_home,
        configured::{
            authentication::{resolve_source, Target},
            identity::{self, Env},
        },
    };
    let mut fixture = Fixture::new();
    let legacy = fixture
        .ctx
        .user_data
        .join("providers")
        .join("codex-legacy-native");
    let other = fixture
        .ctx
        .user_data
        .join("codex-account-profiles")
        .join("acct_00000002");
    write_codex_auth(&fixture.personal, "terminal");
    write_codex_auth(&fixture.app, "other-primary");
    write_codex_auth(&other, "other-profile");
    fixture
        .ctx
        .env
        .insert("CODEX_HOME".into(), legacy.display().to_string());
    fixture.ctx.env.insert(
        codex_home::RUN_AUTH_SOURCE_HOME.into(),
        fixture.personal.display().to_string(),
    );
    let before = snapshot(&fixture.personal);
    assert_eq!(fixture.action("login").0, 202);
    write_codex_auth(&legacy, "selected");
    fs::write(legacy.join("history.jsonl"), b"owned history").unwrap();
    let target = primary_target(&fixture.ctx);
    let observer = observer();
    let current = resolve_source(&fixture.ctx, &target).unwrap();
    assert_eq!(current.home, legacy);
    assert_eq!(current.source.subject.as_deref(), Some("selected"));
    assert_eq!(
        verify_configured(&fixture.ctx, &observer, &target).1["authentication"],
        "verified"
    );
    assert!(legacy.join("log/events").is_file());
    assert_eq!(fixture.action("refresh").1["auth"]["status"], "connected");

    let env = Env::new(fixture.ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let profile_id = "acct_00000002";
    let connection_id = identity::ensure_account(&env, "codex", profile_id).unwrap();
    let target = Target::Managed {
        harness: "codex",
        profile_id: profile_id.into(),
        connection_id,
    };
    assert_eq!(
        verify_configured(&fixture.ctx, &observer, &target).1["authentication"],
        "verified"
    );
    assert!(other.join("log/events").is_file());
    assert!(!fixture.app.join("log").exists());
    assert_eq!(
        fs::read(legacy.join("history.jsonl")).unwrap(),
        b"owned history"
    );
    assert_eq!(snapshot(&fixture.personal), before);
    assert!(!fixture
        .ctx
        .user_data
        .join(".native-codex-metadata")
        .exists());
}

#[cfg(feature = "local-ai")]
fn login_profiles(ctx: &Context) -> crate::flows::login_profiles::LoginProfiles {
    use crate::{connections_runtime::RuntimeAuthority, flows::login_profiles::LoginProfiles};
    let authority = Arc::new(RuntimeAuthority::new());
    let reply = authority.publish_bytes(format!(
        r#"{{"operation":"inventory","incarnationId":"{}","storeEpoch":"fixture","storeRevision":0,"metadataRevision":0,"connections":[]}}"#,
        authority.incarnation()
    ).as_bytes());
    assert_eq!(reply.status, 200, "{}", reply.body);
    LoginProfiles::new(
        ctx.clone(),
        observer(),
        Some(authority),
        Some(ctx.user_data.clone()),
    )
}

#[cfg(feature = "local-ai")]
#[test]
fn codex_auxiliary_state_profile_reservation_counts_app_primary_once() {
    use crate::flows::login::Deps;

    let mut fixture = Fixture::new();
    fixture
        .ctx
        .env
        .insert("CODEX_HOME".into(), fixture.personal.display().to_string());
    let root = fixture.ctx.user_data.join("codex-account-profiles");
    write_codex_auth(&fixture.personal, "terminal");
    for index in 0..9 {
        fs::create_dir_all(root.join(format!("acct_{index:08x}"))).unwrap();
    }
    let before = snapshot(&fixture.personal);
    let owner = "a".repeat(64);
    let request = "accbd137-ed57-46cf-8c52-909744d6e300";
    write_codex_auth(&fixture.app, "app-primary");
    assert!(login_profiles(&fixture.ctx)
        .create_profile("codex", "acct_00000009", &owner, request, None)
        .unwrap()
        .is_none());

    fs::remove_file(fixture.app.join("auth.json")).unwrap();
    let selected = root.join("acct_00000000");
    write_codex_auth(&selected, "selected-profile");
    let profiles = login_profiles(&fixture.ctx);
    let binding = profiles
        .create_profile("codex", "acct_00000009", &owner, request, None)
        .unwrap()
        .expect("terminal-only sign-in cannot reserve an application profile slot");
    assert!(profiles.launch(&binding, &mut |_| Ok(())));
    assert!(root.join("acct_00000009").join("auth.json").is_file());
    assert_eq!(snapshot(&fixture.personal), before);
}

#[cfg(feature = "local-ai")]
#[test]
fn codex_auxiliary_state_selected_profile_does_not_consume_a_second_slot() {
    use crate::flows::login::Deps;

    let mut fixture = Fixture::new();
    let root = fixture.ctx.user_data.join("codex-account-profiles");
    for index in 0..9 {
        fs::create_dir_all(root.join(format!("acct_{index:08x}"))).unwrap();
    }
    let selected = root.join("acct_00000000");
    write_codex_auth(&selected, "selected-profile");
    fixture
        .ctx
        .env
        .insert("CODEX_HOME".into(), selected.display().to_string());
    let result = login_profiles(&fixture.ctx)
        .create_profile(
            "codex",
            "acct_00000009",
            &"a".repeat(64),
            "accbd137-ed57-46cf-8c52-909744d6e300",
            None,
        )
        .unwrap();
    assert!(
        result.is_some(),
        "a selected additional profile already consumes its own slot"
    );
}

#[test]
fn codex_auxiliary_switch_stays_on_an_existing_app_profile() {
    let mut fixture = Fixture::new();
    let profile = fixture
        .ctx
        .user_data
        .join("codex-account-profiles")
        .join("acct_00000001");
    fs::create_dir_all(&profile).unwrap();
    fs::write(profile.join("auth.json"), b"existing sign-in").unwrap();
    fs::write(profile.join("history.jsonl"), b"existing history").unwrap();
    fixture
        .ctx
        .env
        .insert("codex_home".into(), profile.display().to_string());
    let before = snapshot(&fixture.personal);
    assert_eq!(fixture.action("switch_account").0, 202);
    assert_eq!(fs::read(profile.join("auth.json")).unwrap(), b"fixture");
    assert_eq!(
        fs::read(profile.join("history.jsonl")).unwrap(),
        b"existing history"
    );
    assert_eq!(
        fs::read_to_string(profile.join("log/events")).unwrap(),
        "logout\nlogin status\nlogin\n"
    );
    assert_eq!(snapshot(&fixture.personal), before);
    assert!(!fixture.app.exists());
}

#[cfg(feature = "local-ai")]
#[test]
fn codex_auxiliary_setup_replaces_inherited_selection_with_the_app_home() {
    use crate::{
        accounts::owned_login::OwnedLoginControl,
        configured::{authentication::Observer, observation::Catalog},
        flows::{
            setup::Deps,
            setup_sources::{CliLaunch, Qualifier, Row, SetupSources},
        },
    };
    struct Qualified;
    impl Qualifier for Qualified {
        fn row(&self, ctx: &Context, _: &str) -> Result<Option<Row>, ()> {
            Ok(Some(Row {
                state: "auth_required".into(),
                executable_path: ctx.env("FN2_CODEX_EXECUTABLE").map(str::to_owned),
                ..Row::default()
            }))
        }
        fn kimi_launch(&self, _: &Context, _: &Row) -> Option<CliLaunch> {
            None
        }
    }
    let mut fixture = Fixture::new();
    fixture
        .ctx
        .env
        .insert("CODEX_HOME".into(), fixture.personal.display().to_string());
    let before = snapshot(&fixture.personal);
    let observer = Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_800_000_000_000)));
    let sources = SetupSources::new(
        fixture.ctx.clone(),
        observer,
        Arc::new(Qualified),
        Some(fixture.ctx.user_data.clone()),
    );
    let binding = sources
        .resolve("codex-primary", true, None)
        .unwrap()
        .unwrap();
    assert!(
        sources.prepare(&binding, "switch_account"),
        "inherited terminal selection must allow app setup"
    );
    assert!(sources.launch(&binding, &mut |_: &OwnedLoginControl| Ok(())));
    assert_eq!(
        fs::read_to_string(fixture.app.join("log/events")).unwrap(),
        "logout\nlogin status\nlogin\n"
    );
    assert_eq!(fs::read(fixture.app.join("auth.json")).unwrap(), b"fixture");
    assert_eq!(snapshot(&fixture.personal), before);
}
