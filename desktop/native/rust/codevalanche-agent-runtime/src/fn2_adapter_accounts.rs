//! The account facts the FN-2 adapter binds a reservation to.
use super::refusal;
use crate::AgentResult;
use codevalanche_ai_connections::{self as fn2, accounts::{codex_home, profiles::Provider}};
use fn2::{accounts::{identity::Identity, profiles}, configured::{authentication::{resolve_source, Target}, fsx}};
use std::{collections::BTreeMap, path::Path};

pub(super) fn fingerprint(provider: Provider, home: &Path) -> Option<String> {
    match provider {
        Provider::Codex => fn2::usage::codex_credential_fingerprint(home),
        Provider::Claude => fn2::accounts::claude::fingerprint(&home.join(".credentials.json")),
    }
}

/// Q53: the Claude CLI refused the subscription credential the reservation
/// launched with (`observed`); FN-2 records it in the launch's environment.
pub(super) fn record_claude_refusal(
    context: &fn2::Context,
    environment: &BTreeMap<String, String>,
    home: &Path,
    observed: &str,
) -> bool {
    let mut context = context.clone();
    context.env = environment.clone();
    context.now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    fn2::accounts::claude::record_run_refusal(&context, home, Some(observed))
}

/// Whether `connection_id` is the configured identity of the native slot the
/// driver signs in with (`codex-primary`, `claude-primary`) and that slot still
/// resolves to a source.
pub(super) fn configured_slot_resolves(context: &fn2::Context, driver: &str, connection_id: &str) -> bool {
    let slot = match driver {
        "codex" => "codex-primary",
        "anthropic-cli" => "claude-primary",
        _ => return false,
    };
    connection_id.starts_with("cvconn_")
        && resolve_source(context, &Target::Slot { slot, connection_id: connection_id.to_owned() }).is_some()
}

/// The saved profile a connection id names: a configured identity
/// (`cvconn_`) or the id derived from the account
/// (`resolveCodevalancheDesktop{Codex,Claude}ProfileHomeForConnection`).
pub(super) fn profile_row(context: &fn2::Context, provider: Provider, connection_id: &str) -> Option<fn2::json::Value> {
    let rows = fn2::accounts::profiles::list(context, provider);
    if connection_id.starts_with("cvconn_") {
        let root = context.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(str::to_owned).unwrap_or_else(|| context.user_data.to_string_lossy().into_owned());
        let env = fn2::configured::identity::Env::new(Some(&root));
        let harness = if provider == Provider::Codex { "codex" } else { "claude-code" };
        let named = fn2::configured::identity::configured_profiles(&env, harness).into_iter().find(|p| p.configured_connection_id == connection_id)?;
        return rows.into_iter().find(|row| row["profileId"] == named.profile_id.as_str());
    }
    let row = rows.into_iter().find(|row| row["connectionId"] == connection_id)?;
    // Resolve the default account before a same-account profile changes the
    // environment that RunGuard will see. Explicit profiles keep their guard.
    if provider == Provider::Claude
        && fn2::configured::guard::default_connection_id(context, provider).as_deref() == Some(connection_id)
    {
        return None;
    }
    Some(row)
}

/// Selects the exact named account when FN-2 holds a saved profile for
/// `connection_id`: its home becomes the CLI's home. Returns whether it did.
pub(super) fn bind_profile_home(
    context: &fn2::Context,
    provider: Provider,
    connection_id: &str,
    environment: &mut BTreeMap<String, String>,
) -> AgentResult<bool> {
    let Some(profile) = profile_row(context, provider, connection_id) else {
        return Ok(false);
    };
    let id = profile["profileId"].as_str().ok_or_else(|| refusal("native_account_home_missing"))?;
    let home = provider.root(context).join(id);
    if provider == Provider::Codex {
        codex_home::validate_write_home(&context.user_data, &home).map_err(refusal)?;
        codex_home::set_write_home(environment, &home).map_err(refusal)?;
    } else {
        let home = home.to_str().ok_or_else(|| refusal("native_path_unrepresentable"))?;
        environment.insert("CLAUDE_CONFIG_DIR".into(), home.into());
    }
    Ok(true)
}

/// The one full read of a run's Codex home at admission: a CLI already held may
/// take the turn without another start, so no home is admitted by its path alone.
pub(super) fn admit_codex_home(context: &fn2::Context, environment: &BTreeMap<String, String>) -> AgentResult<()> {
    let home = codex_home::env_home(environment).ok_or_else(|| refusal("native_codex_home_unavailable"))?;
    codex_home::validate_run_home(&context.user_data, Path::new(home)).map_err(refusal)
}

/// Reads a Codex home's subscription identity the way the run will
/// (`deriveCodevalancheDesktopCodexRuntimeIdentity`): the account it runs as,
/// or None when deriving it refuses. The composition supplies its identity
/// owner; without one, a current sign-in's account.
pub type CodexPrepare = std::sync::Arc<dyn Fn(&Path) -> Option<String> + Send + Sync>;

/// Select the app's write home independently of the conversation's old home.
pub(super) fn bind_codex_home(
    context: &fn2::Context,
    environment: &mut BTreeMap<String, String>,
    account: Option<(&str, Option<&CodexPrepare>)>,
    _conversation: Option<(&str, &str)>,
) -> AgentResult<()> {
    let Some((connection_id, prepare)) = account else {
        let home = codex_home::OWN_HOME_SEGMENTS.iter().fold(context.user_data.clone(), |p, s| p.join(s));
        codex_home::prepare_write_home(&context.user_data, &home).map_err(refusal)?;
        return codex_home::set_write_home(environment, &home).map_err(refusal);
    };

    let mut scoped = context.clone();
    scoped.env = environment.clone();
    scoped.env.remove(codex_home::RUN_AUTH_SOURCE_HOME);
    let configured = if connection_id.starts_with("cvconn_") {
        let target = Target::Slot { slot: "codex-primary", connection_id: connection_id.to_owned() };
        Some(resolve_source(&scoped, &target).ok_or_else(|| refusal("native_account_credentials_unavailable"))?)
    } else {
        None
    };
    let source = configured.as_ref().map(|current| current.home.clone())
        .or_else(|| codex_home::env_home(environment).map(std::path::PathBuf::from))
        .or_else(|| Provider::Codex.home(&scoped))
        .ok_or_else(|| refusal("native_account_home_missing"))?;
    let matches_account = |account: &str| match configured.as_ref() {
        Some(current) => current.source.subject.as_deref() == Some(account),
        None => profiles::connection_id("codex", account) == connection_id,
    };
    let home = codex_home::run_home_for_account(context, &source, matches_account).map_err(refusal)?;
    // The two reads that make up most of "acquire.account_bound", told apart in the start trace.
    crate::runtime::turn_start_trace::current_step("acquire.codex_home_checked");
    if prepare.is_some_and(|prepare| !prepare(&home).as_deref().is_some_and(matches_account)) {
        return Err(refusal(codex_home::SIGN_IN_REQUIRED));
    }
    codex_home::set_write_home(environment, &home).map_err(refusal)?;
    if configured.is_some() && source != home {
        // The configured connection still validates the source that offered it.
        let source = source.to_str().ok_or_else(|| refusal("native_path_unrepresentable"))?;
        environment.insert(codex_home::RUN_AUTH_SOURCE_HOME.into(), source.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::plan_stores::codex_threads;
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
    struct NoTransport;
    impl fn2::HttpTransport for NoTransport {
        fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
            Err(fn2::TransportError::Upstream)
        }
    }
    struct NoCustody;
    impl fn2::SecretCustody for NoCustody {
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
    #[test]
    fn named_claude_identity_remains_scoped() {
        use std::fs;
        let temp = tempfile::tempdir().unwrap();
        let base = app_folder(temp.path());
        let primary = base.join(".claude");
        let managed = base.join("named");
        let first = r#"{"oauthAccount":{"emailAddress":"first@example.test"}}"#;
        // The terminal's new sign-in, stamped as every sign-in of Claude Code is.
        let second = r#"{"oauthAccount":{"emailAddress":"another@example.test","profileFetchedAt":2000}}"#;
        for home in [&primary, &managed] {
            fs::create_dir(home).unwrap();
            fs::write(home.join(".credentials.json"), b"fixture").unwrap();
            fs::write(home.join(".claude.json"), first).unwrap();
        }
        let terminal = base.join(".claude.json");
        fs::write(&terminal, first).unwrap();
        let observe = |home: &Path| {
            let env = BTreeMap::from([
                ("HOME".into(), base.display().to_string()),
                ("CLAUDE_CONFIG_DIR".into(), home.display().to_string()),
            ]);
            AccountBinding::observe(Provider::Claude, home.into(), &env)
        };
        let active = observe(&primary);
        let named = observe(&managed);
        fs::write(primary.join(".credentials.json"), b"same account renewal").unwrap();
        assert_eq!(active.change(), None);
        fs::write(&terminal, second).unwrap();
        fs::write(primary.join(".credentials.json"), b"replacement fixture").unwrap();
        assert_eq!(named.change(), None);
        assert!(observe(&managed).login.is_some());
        assert_eq!(active.change(), Some(AccountChange::AccountUnreadable));
        assert!(observe(&primary).login.is_none());
        fs::write(primary.join(".claude.json"), second).unwrap();
        assert_eq!(active.change(), Some(AccountChange::AccountChanged));
        assert!(observe(&primary).login.is_some());
    }

    #[test]
    fn configured_codex_offer_follows_the_saved_accounts_own_catalog() {
        use fn2::configured::identity;
        use std::sync::Arc;
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let root = app_folder(temp.path());
        let path = root.to_str().unwrap();
        let env = identity::Env::new(Some(path));
        let profile = "acct_01234567";
        std::fs::create_dir_all(root.join("codex-account-profiles").join(profile)).unwrap();
        let configured = identity::ensure_account(&env, "codex", profile).unwrap();
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json"
        )).unwrap();
        let file = root.join("codex-account-profiles").join(profile).join("auth.json");
        std::fs::write(&file, fixture["auth"]["ready-a"].as_str().unwrap()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let ctx = fn2::Context::new(root.clone(), BTreeMap::from([
            ("HOME".into(), path.into()), ("USERPROFILE".into(), path.into()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), path.into())
        ]), 1_800_000_000_000, Arc::new(NoTransport), Arc::new(NoCustody)).unwrap();
        let first = profiles::connection_id("codex", "acct-b");
        let saved = profiles::connection_id("codex", "acct-a");
        let catalog = fn2::json::json!({
            "codexModelDiscovery":{"state":"live"},
            "connections":[{"connectionId":first,"driverId":"codex"},{"connectionId":saved,"driverId":"codex","profileId":profile}],
            "models":[
                {"modelChoice":{"connectionId":first,"driverId":"codex","modelId":"primary","harnessId":"codex"},
                 "connections":[{"connectionId":first,"catalogState":"fresh"}]},
                {"modelChoice":{"connectionId":saved,"driverId":"codex","modelId":"extra","harnessId":"codex"},
                 "connections":[{"connectionId":saved,"catalogState":"fresh"}]}
            ]
        });
        let mut choice = crate::ports::ModelChoice {
            connection_id: configured.clone(), driver_id: "codex".into(), model_id: "extra".into(), harness_id: "codex".into(),
        };
        let offered = |choice: &crate::ports::ModelChoice| crate::fn2_adapter::managed::offered(&ctx, &catalog, choice);
        assert_eq!(offered(&choice).unwrap().1["connectionId"], configured);
        choice.model_id = "primary".into();
        let error = offered(&choice).expect_err("the saved account never offered the primary model");
        assert_eq!(error.code, "model_choice_not_offered");
    }

    #[test]
    fn codex_write_home_fixture_child() {
        let Some(home) = std::env::var_os("SOL14_FIXTURE_HOME") else { return };
        let home = std::path::PathBuf::from(home);
        if std::env::var_os("SOL14_FIXTURE_RESTART").is_some() {
            let mut env: BTreeMap<String, String> = std::env::vars().collect();
            let app = std::path::PathBuf::from(&env["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]);
            let context = fn2::Context::new(app, env.clone(), 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).unwrap();
            let connection = profiles::connection_id("codex", "acct-a");
            bind_codex_home(&context, &mut env, Some((&connection, None)), None).unwrap();
            assert_eq!(Path::new(&env["CODEX_HOME"]), home);
            std::fs::write(home.join("fixture-restart"), b"reused after restart").unwrap();
        } else {
            assert_eq!(std::env::var_os("CODEX_HOME").as_deref(), Some(home.as_os_str()));
            std::fs::write(home.join("fixture-thread"), b"fixture wrote a thread").unwrap();
        }
    }

    #[test]
    fn default_claude_keeps_its_home_with_a_detached_twin() {
        use fn2::configured::guard::RunGuard;
        use fn2::native_custody::private_acl::secure_private_path;
        use serde_json::json;
        use std::{fs, sync::Arc};

        let temp = tempfile::tempdir().unwrap();
        let base = app_folder(temp.path());
        let app = base.join("data");
        let primary = base.join(".claude");
        let profiles_dir = app.join("claude-account-profiles");
        let twin = profiles_dir.join("acct_0000000b");
        let store = app.join("managed-connection-configuration");
        for dir in [&app, &primary, &profiles_dir, &twin, &store] {
            fs::create_dir(dir).unwrap();
            secure_private_path(dir, true).unwrap();
        }
        let write = |path: std::path::PathBuf, value: serde_json::Value| {
            fs::write(&path, format!("{value}\n")).unwrap();
            secure_private_path(&path, false).unwrap();
        };
        let email = "shared@example.test";
        for home in [&primary, &twin] {
            write(home.join(".claude.json"), json!({"oauthAccount":{"emailAddress":email}}));
            write(home.join(".credentials.json"), json!({"synthetic":true}));
        }
        let named = "cvconn_00000001-0000-4000-8000-000000000002";
        write(twin.join("codevalanche-connection.json"), json!({
            "schemaVersion":1, "harnessId":"claude-code", "profileId":"acct_0000000b",
            "configuredConnectionId":named
        }));
        let store_id = "11111111-1111-4111-8111-111111111111";
        write(app.join("managed-connection-configuration.anchor.json"),
            json!({"schemaVersion":1, "storeId":store_id}));
        write(store.join("state.json"), json!({
            "schemaVersion":1, "storeId":store_id, "requests":[],
            "entries":[{"connectionId":named,"sourceKey":"profile:claude-code:acct_0000000b",
                "revision":2,"label":null,"enabledForNewRuns":false,"detached":true}]
        }));
        let env = BTreeMap::from([
            ("HOME".into(), base.display().to_string()),
            ("CLAUDE_CONFIG_DIR".into(), primary.display().to_string()),
            ("CODEVALANCHE_CLAUDE_CLI_PATH".into(), base.join("absent").display().to_string()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app.display().to_string()),
        ]);
        let ctx = fn2::Context::new(app, env, 0, Arc::new(NoTransport), Arc::new(NoCustody)).unwrap();
        let id = profiles::connection_id("anthropic-cli", email);
        let allowed = |scoped: &fn2::Context, key: &str| {
            RunGuard::capture(scoped, "anthropic-cli", Some(key)).can_dispatch_new_prompt()
        };
        let mut explicit = ctx.clone();
        assert!(bind_profile_home(&ctx, Provider::Claude, named, &mut explicit.env).unwrap());
        assert_eq!(Provider::Claude.home(&explicit), Some(twin));
        assert!(!allowed(&explicit, named));
        assert!(allowed(&ctx, &id));
        let mut selected = ctx.clone();
        bind_profile_home(&ctx, Provider::Claude, &id, &mut selected.env).unwrap();
        assert!(allowed(&selected, &id));
        assert_eq!(Provider::Claude.home(&selected), Some(primary));
        assert!(profile_row(&ctx, Provider::Claude, &id).is_none());
    }

    #[test]
    fn codex_native_session_reconnects_and_reuses_owned_account_after_restart() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json")).unwrap();
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required")).unwrap();
        let root = temp.path();
        let personal = root.join("personal");
        let terminal = personal.join(".codex");
        let app = root.join("app");
        std::fs::create_dir_all(&terminal).unwrap();
        std::fs::create_dir(&app).unwrap();
        let auth = terminal.join("auth.json");
        std::fs::write(&auth, fixture["auth"]["ready-a"].as_str().unwrap()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        std::fs::write(terminal.join("terminal-thread"), b"terminal history").unwrap();
        let snapshot = || {
            std::fs::read_dir(&terminal).unwrap().map(|entry| {
                let entry = entry.unwrap();
                (entry.file_name(), (entry.metadata().unwrap().modified().unwrap(), std::fs::read(entry.path()).unwrap()))
            }).collect::<BTreeMap<_, _>>()
        };
        let before = snapshot();
        let show = |p: &Path| p.to_string_lossy().into_owned();
        let override_key = if cfg!(windows) { "Codex_Home" } else { "CODEX_HOME" };
        let mut env = BTreeMap::from([
            ("HOME".into(), show(&personal)),
            ("USERPROFILE".into(), show(&personal)),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), show(&app)),
            (override_key.into(), show(&terminal)),
        ]);
        let signed_in = |env: &BTreeMap<String, String>| {
            fn2::Context::new(app.clone(), env.clone(), 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).unwrap()
        };
        let context = signed_in(&env);
        let connection = fn2::accounts::profiles::connection_id("codex", "acct-a");
        let error = bind_codex_home(&context, &mut env, Some((&connection, None)), None)
            .err().expect("a terminal-only session must use native sign-in");
        assert_eq!(error.code, "codex_cli_not_signed_in");
        assert_eq!(std::fs::read_dir(&app).unwrap().count(), 0, "a missing app session creates no copy");
        assert_eq!(snapshot(), before);

        let own = app.join("providers").join("codex-subscription");
        let profile = app.join("codex-account-profiles").join("acct_01234567");
        let native_sign_in = |home: &Path, account: &str| {
            std::fs::create_dir_all(home).unwrap();
            let file = home.join("auth.json");
            let mut native: serde_json::Value = serde_json::from_str(fixture["auth"][account].as_str().unwrap()).unwrap();
            native["tokens"]["refresh_token"] = "synthetic-app-native-session".into();
            std::fs::write(&file, serde_json::to_vec(&native).unwrap()).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
            }
        };
        native_sign_in(&own, "ready-b");
        let other = std::fs::read(own.join("auth.json")).unwrap();
        assert_eq!(codex_home::ready_account(&own).as_deref(), Some("acct-b"));
        assert_eq!(bind_codex_home(&context, &mut env, Some((&connection, None)), None).err().unwrap().code, "codex_cli_not_signed_in");
        assert_eq!(std::fs::read(own.join("auth.json")).unwrap(), other);

        native_sign_in(&profile, "ready-a");
        let profile_auth = profile.join("auth.json");
        let first_app_session = std::fs::read(&profile_auth).unwrap();
        assert_ne!(first_app_session, std::fs::read(&auth).unwrap());
        let original = env.clone();
        let context = signed_in(&original);
        bind_codex_home(&context, &mut env, Some((&connection, None)), None).unwrap();
        let selected = env.get("CODEX_HOME").expect("a single explicit CODEX_HOME");
        let selected = Path::new(selected);
        assert_eq!(selected, profile);
        assert!(!app.join("codex-run-homes").exists());
        assert_eq!(std::fs::read(own.join("auth.json")).unwrap(), other);
        assert_eq!(env.keys().filter(|name| name.eq_ignore_ascii_case("CODEX_HOME")).count(), 1);
        assert_eq!(codex_home::ready_account(selected).as_deref(), Some("acct-a"));
        let child = |environment: &BTreeMap<String, String>, restart| {
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            command
                .args(["--exact", concat!(module_path!(), "::codex_write_home_fixture_child").split_once("::").unwrap().1])
                .env_clear()
                .envs(environment)
                .env("SOL14_FIXTURE_HOME", selected);
            if restart {
                command.env("SOL14_FIXTURE_RESTART", "1");
            }
            assert!(command.status().unwrap().success());
        };
        child(&env, false);
        assert_eq!(std::fs::read(selected.join("fixture-thread")).unwrap(), b"fixture wrote a thread");
        assert_eq!(snapshot(), before);
        // The native owner renews the file in the same profile between runs.
        assert_eq!(std::fs::read(&profile_auth).unwrap(), first_app_session);
        let mut renewed: serde_json::Value = serde_json::from_slice(&first_app_session).unwrap();
        renewed["tokens"]["refresh_token"] = "synthetic-app-renewed-session".into();
        renewed["last_refresh"] = "2026-11-20T00:00:00Z".into();
        std::fs::write(&profile_auth, serde_json::to_vec(&renewed).unwrap()).unwrap();
        let renewed = std::fs::read(&profile_auth).unwrap();
        child(&original, true);
        assert_eq!(std::fs::read(profile.join("fixture-restart")).unwrap(), b"reused after restart");
        assert_eq!(std::fs::read(&profile_auth).unwrap(), renewed);
        assert_eq!(snapshot(), before);

        // The configured primary keeps its app source and account despite the terminal hint.
        use fn2::{configured::identity, feed::run_source::NativeRunSource};
        let app_text = show(&app);
        let connection = identity::ensure_slot(&identity::Env::new(Some(&app_text)), "codex-primary").unwrap();
        let mut scoped = context.clone();
        scoped.env.remove(override_key);
        scoped.env.insert("CODEX_HOME".into(), show(&terminal));
        let source = NativeRunSource::capture(&scoped, &connection, "codex", None).unwrap();
        let reference = source.source_reference();
        let mut child_env = scoped.env.clone();
        bind_codex_home(&scoped, &mut child_env, Some((&connection, None)), None).unwrap();
        assert_eq!(child_env["CODEX_HOME"], show(&own));
        scoped.env = child_env;
        let guard = fn2::configured::guard::RunGuard::capture(&scoped, "codex", Some(&connection));
        assert_eq!(guard.configured_connection_id(), Some(connection.as_str()));
        let lease = NativeRunSource::capture(&scoped, &connection, "codex", Some(reference)).unwrap();
        assert!(lease.assert_current().is_ok());
        assert_eq!(snapshot(), before);
        println!("SOL14 fresh and restarted fixture processes used the same native app profile; terminal names, contents and modification times unchanged");
    }

    #[test]
    fn codex_write_home_binding_refuses_a_replaced_directory() {
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required")).unwrap();
        let home = temp.path().join("owned");
        let auth = br#"{"tokens":{"account_id":"synthetic","access_token":"test"}}"#;
        std::fs::create_dir(&home).unwrap();
        std::fs::write(home.join("auth.json"), auth).unwrap();
        let binding = AccountBinding::observe(Provider::Codex, home.clone(), &BTreeMap::new());
        assert!(binding.change().is_none());

        std::fs::rename(&home, temp.path().join("previous")).unwrap();
        std::fs::create_dir(&home).unwrap();
        std::fs::write(home.join("auth.json"), auth).unwrap();
        assert_eq!(binding.change(), Some(AccountChange::AccountUnreadable));
    }

    #[test]
    fn codex_write_home_preserves_legacy_reference_and_ignores_shared_history_choice() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json")).unwrap();
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required")).unwrap();
        let root = app_folder(temp.path());
        let (home, user_data) = (root.join("home"), root.join("user-data"));
        let (own, shared) = (user_data.join("providers").join("codex-subscription"), home.join(".codex"));
        let write_auth = |home: &Path, kind: &str| {
            let auth = home.join("auth.json");
            std::fs::write(&auth, fixture["auth"][kind].as_str().unwrap()).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o600)).unwrap();
            }
        };
        for dir in [&own, &shared] {
            std::fs::create_dir_all(dir).unwrap();
            write_auth(dir, "ready-a");
        }
        let shared_id = codex_threads::home_id(shared.to_str().unwrap()).unwrap();
        let store = root.join("codex-threads.json");
        let binding = serde_json::json!({"connectionId":"c".repeat(32),"driverId":"codex","credentialFingerprint":"f".repeat(32),"codexHomeId":shared_id,"modelId":"m"});
        let record = serde_json::json!({"workspaceId":"cws_a","conversationId":"cwc_old","threadId":"t1","updatedAt":"2026-10-01T00:00:00.000Z","binding":binding});
        std::fs::write(&store, serde_json::json!({"format":codex_threads::STORE_FORMAT,"records":[record]}).to_string()).unwrap();
        let text = |p: &Path| p.to_string_lossy().into_owned();
        let env = BTreeMap::from([
            ("HOME".to_owned(), text(&home)),
            ("USERPROFILE".to_owned(), text(&home)),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), text(&user_data)),
            ("CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH".to_owned(), text(&store)),
        ]);
        let context = fn2::Context::new(user_data.clone(), env.clone(), 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).unwrap();
        let connection = fn2::accounts::profiles::connection_id("codex", "acct-a");
        let bound = |environment: BTreeMap<String, String>, default_account: bool, conversation: &str| {
            let mut environment = environment;
            let account = default_account.then_some((connection.as_str(), None));
            bind_codex_home(&context, &mut environment, account, Some(("cws_a", conversation))).unwrap();
            environment["CODEX_HOME"].clone()
        };
        assert_eq!(bound(env.clone(), true, "cwc_new"), text(&own), "separated: a new conversation runs in the own home");
        assert_eq!(bound(env.clone(), true, "cwc_old"), text(&own), "a shared thread starts in the app home");
        assert_eq!(bound(env.clone(), false, "cwc_new"), text(&own));
        let mut named = env.clone();
        named.insert("CODEX_HOME".into(), text(&shared));
        assert_eq!(bound(named, true, "cwc_old"), text(&own), "an external override supplies credentials only");
        // The shared sign-in is gone: the old conversation continues in the own home.
        std::fs::remove_file(shared.join("auth.json")).unwrap();
        assert_eq!(bound(env.clone(), true, "cwc_old"), text(&own));
        // An expired (renewable) sign-in there still counts for separation,
        // but the run does not prepare in it: the own home too.
        write_auth(&shared, "expired-a");
        assert_eq!(bound(env.clone(), true, "cwc_old"), text(&own));
        // The composition's identity owner decides when it is supplied.
        write_auth(&shared, "ready-a");
        let prepare: CodexPrepare = std::sync::Arc::new(codex_home::ready_account);
        let mut environment = env.clone();
        bind_codex_home(&context, &mut environment, Some((connection.as_str(), Some(&prepare))), Some(("cws_a", "cwc_old"))).unwrap();
        assert_eq!(environment["CODEX_HOME"], text(&own), "the identity owner checks the app home");
        // A legacy shared-history preference does not change the write destination.
        std::fs::write(user_data.join("codex-history-separation.json"), fixture["separationFiles"]["shared"].as_str().unwrap()).unwrap();
        assert_eq!(bound(env, true, "cwc_new"), text(&own));
        assert_eq!(codex_threads::home_ids(&codex_threads::StoreEnv::native(context.env.clone()), "cws_a", "cwc_old").unwrap(), [shared_id].into_iter().collect());
    }
}

/// n10 M0-8 (R13, decided by the integrator at 21:53Z): what a run's login is
/// bound to. The account itself when the login names one (Claude:
/// `oauthAccount` of `.claude.json`; Codex: `tokens.account_id`), so a token
/// refresh, which rewrites the login file, or Claude's own state rewrites of
/// `.claude.json`, never end the run. A login that names no account (an API
/// key, an older layout) stays bound to the file, as before.
/// No `Debug`: the digest never reaches a log, even a test's (RV1 M3).
#[derive(Clone, PartialEq, Eq)]
pub(super) enum Bound {
    Account(String),
    Login(Option<String>),
}
/// Why a run's login no longer holds. Never says which account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AccountChange {
    /// Another account (or, for a login bound to the file, another file).
    AccountChanged,
    /// The login file is gone or empty.
    CredentialsMissing,
    /// The file that names the account stayed unreadable.
    AccountUnreadable,
}
impl AccountChange {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            AccountChange::AccountChanged => "account_changed",
            AccountChange::CredentialsMissing => "credentials_missing",
            AccountChange::AccountUnreadable => "account_unreadable",
        }
    }
}
pub(super) struct AccountBinding {
    pub provider: Provider,
    pub home: std::path::PathBuf,
    /// The login file's metadata at the start (Q53's refusal record names it).
    pub login: Option<String>,
    pub bound: Bound,
    named: bool,
    default_claude: bool,
    codex_home_identity: Option<(u64, u64)>,
    /// The metadata the last identity was read at, and that identity: the
    /// account is read again only when one of its files changed.
    seen: std::sync::Mutex<Option<(String, String)>>,
    /// The app's own removals and sign-outs at the last look (`withdrawn`).
    withdrawals: std::sync::atomic::AtomicU64,
}
/// How many times an identity that cannot be read is read again, and how far apart.
const UNREADABLE_RETRIES: u32 = 3;
const UNREADABLE_RETRY_GAP: std::time::Duration = std::time::Duration::from_millis(100);
fn codex_home_identity(home: &Path) -> Option<(u64, u64)> {
    if !profiles::plain_path(home) {
        return None;
    }
    let stat = fsx::lstat(home).ok()?;
    (stat.dir && !stat.link).then_some((stat.dev, stat.ino))
}

impl AccountBinding {
    pub(super) fn observe(provider: Provider, home: std::path::PathBuf, environment: &BTreeMap<String, String>) -> Self {
        // Counted before the account is read: what is removed after this is seen.
        let withdrawals = profiles::withdrawals().into();
        let named = environment.get("CLAUDE_CONFIG_DIR").is_some_and(|dir| !fn2::trim_ecma(dir).is_empty());
        let login = fingerprint(provider, &home);
        let codex_home_identity = (provider == Provider::Codex).then(|| codex_home_identity(&home)).flatten();
        let default_claude = provider == Provider::Claude
            && fn2::accounts::identity::default_claude_home(&home, environment);
        let binding = Self {
            provider, home, login: login.clone(), bound: Bound::Login(login), named, default_claude,
            codex_home_identity, seen: std::sync::Mutex::new(None), withdrawals,
        };
        // RV1 F4: a file caught mid-write at the start is read again before
        // the binding falls back to the login file (which a refresh rewrites).
        let mut identity = binding.identity();
        for _ in 0..UNREADABLE_RETRIES {
            if identity != Identity::Unreadable {
                break;
            }
            std::thread::sleep(UNREADABLE_RETRY_GAP);
            identity = binding.identity();
        }
        if binding.conflicting_accounts() {
            return Self { login: None, bound: Bound::Login(None), ..binding };
        }
        let bound = match identity {
            Identity::Account(account) => Bound::Account(account),
            _ => Bound::Login(fingerprint(provider, &binding.home)),
        };
        Self { bound, ..binding }
    }
    fn conflicting_accounts(&self) -> bool {
        self.default_claude && fn2::accounts::identity::conflicting_claude_accounts(&self.home)
    }
    /// The metadata of every file the identity is read from.
    fn files(&self) -> String {
        let stat = |path: &Path| fn2::accounts::claude::fingerprint(path).unwrap_or_default();
        match self.provider {
            Provider::Codex => stat(&self.home.join("auth.json")),
            Provider::Claude => {
                let parent = self.home.parent().map(|p| stat(&p.join(".claude.json"))).unwrap_or_default();
                format!("{}|{}|{}", stat(&self.home.join(".credentials.json")), stat(&self.home.join(".claude.json")), parent)
            }
        }
    }
    fn identity(&self) -> Identity {
        let files = self.files();
        let mut seen = self.seen.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, account)) = seen.as_ref() {
            if *at == files {
                return Identity::Account(account.clone());
            }
        }
        let identity = match self.provider {
            Provider::Claude if self.conflicting_accounts() => Identity::Unreadable,
            Provider::Claude => fn2::accounts::identity::claude_identity(&self.home, self.named),
            Provider::Codex => fn2::accounts::identity::codex_identity(&self.home),
        };
        // Only an account read is remembered; anything else is read again.
        *seen = match &identity {
            Identity::Account(account) => Some((files, account.clone())),
            _ => None,
        };
        identity
    }
    /// [`Self::change`], asked only when the app itself removed an account or
    /// signed one out since the last look: in memory, for every wake. What
    /// happens outside the app is left to the checks on disk.
    pub(super) fn withdrawn(&self) -> Option<AccountChange> {
        let now = profiles::withdrawals();
        if self.withdrawals.load(std::sync::atomic::Ordering::Acquire) == now {
            return None;
        }
        // The turn and the owner of its run both look: a withdrawal counts as
        // seen only once the account was read and still holds.
        let change = self.change();
        if change.is_none() {
            self.withdrawals.store(now, std::sync::atomic::Ordering::Release);
        }
        change
    }
    /// `None` while the run's login still holds.
    /// A login or a state file caught mid-write (empty, gone for an instant,
    /// half written) is read again, `UNREADABLE_RETRIES` times
    /// `UNREADABLE_RETRY_GAP` apart, before anything ends (RV1 F1).
    pub(crate) fn change(&self) -> Option<AccountChange> {
        if self.provider == Provider::Codex && (self.codex_home_identity.is_none() || self.codex_home_identity != codex_home_identity(&self.home)) {
            return Some(AccountChange::AccountUnreadable);
        }
        let mut last = AccountChange::AccountUnreadable;
        for attempt in 0..=UNREADABLE_RETRIES {
            if attempt > 0 {
                std::thread::sleep(UNREADABLE_RETRY_GAP);
            }
            last = match &self.bound {
                Bound::Login(_) if self.conflicting_accounts() => AccountChange::AccountUnreadable,
                Bound::Login(observed) => match fingerprint(self.provider, &self.home) {
                    current if current == *observed => return None,
                    None => AccountChange::CredentialsMissing,
                    Some(_) => return Some(AccountChange::AccountChanged),
                },
                Bound::Account(account) => return account_change(account, || self.identity(), || std::thread::sleep(UNREADABLE_RETRY_GAP)),
            };
        }
        Some(last)
    }
}

/// `None` while the run's account still holds, reading it `read` (up to
/// `UNREADABLE_RETRIES` more times, with `wait` between reads).
/// Another account ends the run only when two reads in a row name the same
/// one (RV1 R1, Sol #24 S24-M08-01): a state file replaced by delete and
/// rename can let an old copy answer for an instant, also right after a read
/// that named nobody. Another account first seen at the last read is not
/// confirmed: the run keeps going and the next check reads again.
fn account_change(account: &str, mut read: impl FnMut() -> Identity, mut wait: impl FnMut()) -> Option<AccountChange> {
    let mut last = AccountChange::AccountUnreadable;
    let mut seen_other: Option<String> = None;
    for attempt in 0..=UNREADABLE_RETRIES {
        if attempt > 0 {
            wait();
        }
        let identity = read();
        let previous = seen_other.take();
        last = match identity {
            Identity::Account(current) if current == account => return None,
            Identity::Account(current) if previous.as_deref() == Some(current.as_str()) => {
                return Some(AccountChange::AccountChanged)
            }
            Identity::Account(current) => {
                seen_other = Some(current);
                AccountChange::AccountChanged
            }
            Identity::NoLogin => AccountChange::CredentialsMissing,
            // Half written, or for an instant naming nobody.
            Identity::Unreadable | Identity::NoAccount => AccountChange::AccountUnreadable,
        };
    }
    if seen_other.is_some() {
        return None;
    }
    Some(last)
}

#[cfg(test)]
#[path = "fn2_adapter_accounts_n10_m0_8_tests.rs"]
mod n10_m0_8_tests;

// The port's clock: every read takes the time of the read.
#[cfg(test)]
#[path = "fn2_adapter_send_start_tests.rs"]
mod send_start_tests;

impl super::Fn2AiPort {
    /// DRUM-ZI 28 Nov 2026: the port is composed once, when the app opens,
    /// and its context kept that moment as "now". A Claude sign-in checked
    /// after the app opened was then "from the future" for every Send: not
    /// signed in, the model not offered, five reads a second apart, while
    /// the window, which reads with the real time, showed it signed in.
    /// Every read takes the time of the read.
    pub(super) fn now(&self) -> fn2::Context {
        let mut context = self.context.clone();
        context.now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(context.now_ms, |elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX));
        context
    }
}
